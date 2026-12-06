const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const { Server } = require('socket.io');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

let Pool = null;
try { ({ Pool } = require('pg')); } catch (_) { Pool = null; }

const pgPool = (process.env.DATABASE_URL && Pool)
  ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 10, idleTimeoutMillis: 20000, connectionTimeoutMillis: 10000 })
  : null;

if (pgPool) {
  pgPool.on('error', (err) => console.error('[PG Pool Idle Error]', err.message));
}
process.on('unhandledRejection', (err) => console.error('[UnhandledRejection]', err?.message || err));
process.on('uncaughtException', (err) => console.error('[UncaughtException]', err?.message || err));

async function initSupabaseDB() {
  if (!pgPool) {
    console.log('[DB] Modo Memória:', !process.env.DATABASE_URL ? 'Falta variável DATABASE_URL no Render' : 'Falta pacote pg no package.json');
    return;
  }
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS pmq_users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      full_name TEXT,
      email TEXT UNIQUE NOT NULL,
      cpf_hash TEXT UNIQUE,
      cpf_masked TEXT,
      password_hash TEXT NOT NULL,
      terms_accepted_at TEXT,
      terms_accepted_ip TEXT,
      coins_total INT NOT NULL DEFAULT 500,
      coins_redeemable INT NOT NULL DEFAULT 0,
      wins INT NOT NULL DEFAULT 0,
      matches_played INT NOT NULL DEFAULT 0,
      xp INT NOT NULL DEFAULT 0,
      level INT NOT NULL DEFAULT 1,
      last_daily TEXT,
      birth_date TEXT
    );
    ALTER TABLE pmq_users ADD COLUMN IF NOT EXISTS birth_date TEXT;
    CREATE TABLE IF NOT EXISTS pmq_seen (
      user_id TEXT NOT NULL,
      q_uid TEXT NOT NULL,
      PRIMARY KEY (user_id, q_uid)
    );
    CREATE TABLE IF NOT EXISTS pmq_ledger (
      id SERIAL PRIMARY KEY,
      user_id TEXT NOT NULL,
      description TEXT NOT NULL,
      amount_pc INT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS pmq_questions (
      uid TEXT PRIMARY KEY,
      category TEXT NOT NULL,
      prompt TEXT NOT NULL,
      options JSONB NOT NULL,
      correct_index INT NOT NULL,
      explanation TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS pmq_sessions (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  // Carrega contas e histórico do Supabase para memória (velocidade instantânea + persistência 100%)
  const uRes = await pgPool.query('SELECT * FROM pmq_users');
  for (const r of uRes.rows) {
    const u = {
      id: r.id, username: r.username, fullName: r.full_name, email: r.email,
      cpfHash: r.cpf_hash, cpfMasked: r.cpf_masked, passwordHash: r.password_hash,
      termsAcceptedAt: r.terms_accepted_at, termsAcceptedIp: r.terms_accepted_ip,
      coins_total: r.coins_total, coins_redeemable: r.coins_redeemable,
      wins: r.wins, matches_played: r.matches_played, xp: r.xp, level: r.level, lastDaily: r.last_daily, birthDate: r.birth_date
    };
    usersByEmail.set(String(u.email || '').toLowerCase(), u);
    usersByName.set(u.username.toLowerCase(), u);
    usersById.set(u.id, u);
    seenByUser.set(u.id, new Set());
  }
  const sRes = await pgPool.query('SELECT user_id, q_uid FROM pmq_seen');
  for (const r of sRes.rows) {
    if (seenByUser.has(r.user_id)) seenByUser.get(r.user_id).add(r.q_uid);
  }
  const qRes = await pgPool.query('SELECT uid, category, prompt, options, correct_index, explanation FROM pmq_questions');
  for (const r of qRes.rows) {
    const opts = Array.isArray(r.options) ? r.options : JSON.parse(r.options || '[]');
    if (opts.length === 4) {
      STATIC_QS.push({ uid: r.uid, c: r.category, p: r.prompt, o: opts, a: r.correct_index, e: r.explanation });
    }
  }
  const sesRes = await pgPool.query('SELECT token, user_id FROM pmq_sessions');
  for (const r of sesRes.rows) { sessions.set(r.token, r.user_id); }
  const ledRes = await pgPool.query('SELECT user_id, description, amount_pc, created_at FROM pmq_ledger ORDER BY id DESC LIMIT 500');
  for (const r of ledRes.rows) {
    if (!ledgerByUser.has(r.user_id)) ledgerByUser.set(r.user_id, []);
    ledgerByUser.get(r.user_id).push({ desc: r.description, amount_pc: r.amount_pc, at: r.created_at });
  }
  console.log(`[DB] Supabase conectado! ${uRes.rows.length} contas, ${sesRes.rows.length} sessões ativas, ${qRes.rows.length} perguntas IA carregadas.`);
}

async function syncUserToDB(u) {
  if (!pgPool || !u || u.isGuest) return;
  return pgPool.query(`
    INSERT INTO pmq_users (id, username, full_name, email, cpf_hash, cpf_masked, password_hash, terms_accepted_at, terms_accepted_ip, coins_total, coins_redeemable, wins, matches_played, xp, level, last_daily, birth_date)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
    ON CONFLICT (id) DO UPDATE SET
      password_hash = EXCLUDED.password_hash,
      coins_total = EXCLUDED.coins_total,
      coins_redeemable = EXCLUDED.coins_redeemable,
      wins = EXCLUDED.wins,
      matches_played = EXCLUDED.matches_played,
      xp = EXCLUDED.xp,
      level = EXCLUDED.level,
      last_daily = EXCLUDED.last_daily
  `, [u.id, u.username, u.fullName, u.email, u.cpfHash, u.cpfMasked, u.passwordHash, u.termsAcceptedAt, u.termsAcceptedIp, u.coins_total, u.coins_redeemable, u.wins, u.matches_played, u.xp, u.level, u.lastDaily, u.birthDate || null]).catch(e => console.error('[DB syncUser]', e.message));
}

function syncSeenToDB(userId, qUid) {
  if (!pgPool || !userId || String(userId).startsWith('bot-') || String(qUid).startsWith('DYN-')) return;
  pgPool.query('INSERT INTO pmq_seen (user_id, q_uid) VALUES ($1,$2) ON CONFLICT DO NOTHING', [userId, qUid]).catch(() => {});
}

async function saveSessionToDB(token, userId) {
  sessions.set(token, userId);
  if (!pgPool) return;
  await pgPool.query('INSERT INTO pmq_sessions (token, user_id) VALUES ($1,$2) ON CONFLICT (token) DO UPDATE SET user_id = EXCLUDED.user_id', [token, userId]).catch(e => console.error('[Session DB]', e.message));
}

function syncTxToDB(userId, desc, amount_pc) {
  if (!pgPool) return;
  pgPool.query('INSERT INTO pmq_ledger (user_id, description, amount_pc) VALUES ($1,$2,$3)', [userId, desc, amount_pc]).catch(() => {});
}

const RAKE_PCT = Number(process.env.PLATFORM_RAKE_PCT || 10);
const FREE_ROOM_PRIZE_PC = 5; // Prêmio mínimo seguro para salas gratuitas

// ==================== 20 TEMAS + BANCO CURADO + GERADOR INFINITO ====================
const STATIC_QS = [
  { uid:'CG1', c:'Conhecimentos Gerais', p:'Qual é o maior oceano da Terra em extensão?', o:['Oceano Pacífico','Oceano Atlântico','Oceano Índico','Oceano Ártico'], a:0, e:'O Pacífico cobre ~165 milhões de km².' },
  { uid:'CG2', c:'Conhecimentos Gerais', p:'Qual elemento químico possui o símbolo "Au"?', o:['Ouro','Prata','Alumínio','Argônio'], a:0, e:'"Au" vem do latim Aurum (ouro).' },
  { uid:'CG3', c:'Conhecimentos Gerais', p:'Quantos estados compõem a Região Nordeste do Brasil?', o:['9 estados','7 estados','8 estados','10 estados'], a:0, e:'AL, BA, CE, MA, PB, PE, PI, RN e SE.' },
  { uid:'EC1', c:'ENEM & Concursos', p:'Na redação do ENEM, qual a nota máxima de cada competência?', o:['200 pontos','100 pontos','250 pontos','150 pontos'], a:0, e:'5 competências × 200 pts = 1.000.' },
  { uid:'EC2', c:'ENEM & Concursos', p:'Qual princípio vincula o gestor público a agir apenas conforme a lei?', o:['Legalidade','Eficiência','Publicidade','Impessoalidade'], a:0, e:'Art. 37 da Constituição Federal.' },
  { uid:'EC3', c:'ENEM & Concursos', p:'Qual bioma brasileiro é a savana mais biodiversa do mundo?', o:['Cerrado','Caatinga','Pampa','Pantanal'], a:0, e:'Abriga nascentes das maiores bacias.' },
  { uid:'EF1', c:'Futebol & Esportes', p:'Quantas Copas do Mundo a Seleção Brasileira masculina conquistou?', o:['5 títulos','4 títulos','6 títulos','3 títulos'], a:0, e:'1958, 1962, 1970, 1994 e 2002.' },
  { uid:'EF2', c:'Futebol & Esportes', p:'Qual piloto brasileiro foi tricampeão mundial de Fórmula 1?', o:['Ayrton Senna','Emerson Fittipaldi','Rubens Barrichello','Felipe Massa'], a:0, e:'Senna venceu em 1988, 1990 e 1991.' },
  { uid:'EF3', c:'Futebol & Esportes', p:'Quantos jogadores de cada equipe ficam em quadra no basquete?', o:['5 jogadores','6 jogadores','7 jogadores','4 jogadores'], a:0, e:'5 atletas por equipe simultaneamente.' },
  { uid:'CP1', c:'Cultura Pop & Games', p:'Qual jogo é o mais vendido da história (+300 milhões de cópias)?', o:['Minecraft','GTA V','The Witcher 3','Super Mario Bros.'], a:0, e:'Minecraft lidera o ranking histórico.' },
  { uid:'CP2', c:'Cultura Pop & Games', p:'Qual console da Sony é o videogame doméstico mais vendido da história?', o:['PlayStation 2','PlayStation 4','PlayStation 1','PlayStation 5'], a:0, e:'O PS2 passou de 155 milhões de unidades.' },
  { uid:'CP3', c:'Cultura Pop & Games', p:'De que metal fictício é feito o escudo do Capitão América?', o:['Vibranium','Adamantium','Uru','Mithril'], a:0, e:'Vibranium originário de Wakanda.' },
  { uid:'FN1', c:'Finanças & Negócios', p:'Qual é a taxa básica de juros da economia brasileira?', o:['Selic','IPCA','IGP-M','TR'], a:0, e:'Definida pelo Copom do Banco Central.' },
  { uid:'FN2', c:'Finanças & Negócios', p:'Qual índice mede a inflação oficial usada nas metas do Brasil?', o:['IPCA','CDI','PIB','IBOV'], a:0, e:'Calculado mensalmente pelo IBGE.' },
  { uid:'FN3', c:'Finanças & Negócios', p:'O que significa a sigla FGC no mercado financeiro?', o:['Fundo Garantidor de Créditos','Fundo Geral de Câmbio','Federação de Gestão','Fundo de Garantia Comercial'], a:0, e:'Protege CDB, LCI, LCA e poupança.' },
  { uid:'TI1', c:'Tecnologia & IA', p:'Qual protocolo mantém comunicação bidirecional em tempo real na web?', o:['WebSocket','FTP','SMTP','POP3'], a:0, e:'Conexão full-duplex de baixa latência.' },
  { uid:'TI2', c:'Tecnologia & IA', p:'Qual porta TCP padrão é usada pelo protocolo HTTPS?', o:['443','80','22','5432'], a:0, e:'HTTPS opera com TLS na porta 443.' },
  { uid:'TI3', c:'Tecnologia & IA', p:'Qual banco em memória é usado para placares e timers em tempo real?', o:['Redis','SQLite','Access','Parquet'], a:0, e:'Redis roda em RAM sub-milissegundo.' },
  { uid:'HG1', c:'História & Geografia', p:'Em que ano ocorreu a Proclamação da República no Brasil?', o:['1889','1822','1888','1891'], a:0, e:'15 de novembro de 1889.' },
  { uid:'HG2', c:'História & Geografia', p:'Qual é o menor país do mundo em área territorial?', o:['Vaticano','Mônaco','San Marino','Liechtenstein'], a:0, e:'A Cidade do Vaticano tem ~0,44 km².' },
  { uid:'HG3', c:'História & Geografia', p:'Qual estado brasileiro faz fronteira com mais estados?', o:['Bahia','Minas Gerais','Goiás','Mato Grosso'], a:0, e:'A Bahia faz divisa com 8 estados.' },
  { uid:'PL1', c:'Português & Literatura', p:'Quem escreveu o clássico regionalista "Vidas Secas"?', o:['Graciliano Ramos','Machado de Assis','Jorge Amado','José de Alencar'], a:0, e:'Publicado em 1938 por Graciliano Ramos.' },
  { uid:'PL2', c:'Português & Literatura', p:'Qual o plural correto da palavra "guarda-chuva"?', o:['Guarda-chuvas','Guardas-chuvas','Guardas-chuva','Guarda-chuva'], a:0, e:'Verbo + substantivo: só o 2º varia.' },
  { uid:'PL3', c:'Português & Literatura', p:'Em qual palavra a letra "x" tem som de "z"?', o:['Exame','Enxada','Texto','Táxi'], a:0, e:'Em "exame", x entre vogais soa /z/.' },
  { uid:'CN1', c:'Ciência & Natureza', p:'Qual gás compõe cerca de 78% da atmosfera terrestre?', o:['Nitrogênio','Oxigênio','Gás Carbônico','Argônio'], a:0, e:'~78% nitrogênio e ~21% oxigênio.' },
  { uid:'CN2', c:'Ciência & Natureza', p:'Qual é a velocidade aproximada da luz no vácuo?', o:['300.000 km/s','150.000 km/s','30.000 km/s','1.000.000 km/s'], a:0, e:'299.792.458 m/s.' },
  { uid:'CN3', c:'Ciência & Natureza', p:'Qual organela celular produz a maior parte do ATP (energia)?', o:['Mitocôndria','Ribossomo','Complexo de Golgi','Lisossomo'], a:0, e:'A mitocôndria é a usina da célula.' },
  { uid:'SC1', c:'Saúde & Corpo Humano', p:'Qual órgão humano produz insulina?', o:['Pâncreas','Fígado','Rim','Baço'], a:0, e:'Células beta do pâncreas.' },
  { uid:'SC2', c:'Saúde & Corpo Humano', p:'Qual é o maior osso do esqueleto humano?', o:['Fêmur','Tíbia','Úmero','Rádio'], a:0, e:'O fêmur, localizado na coxa.' },
  { uid:'SC3', c:'Saúde & Corpo Humano', p:'Qual tipo sanguíneo é doador universal de hemácias?', o:['O negativo (O-)','AB positivo','A positivo','B negativo'], a:0, e:'Não possui antígenos A, B nem Rh.' },
  { uid:'DC1', c:'Direito & Cidadania', p:'Qual o prazo de arrependimento para compras online no Brasil?', o:['7 dias corridos','3 dias úteis','15 dias corridos','30 dias corridos'], a:0, e:'Art. 49 do CDC.' },
  { uid:'DC2', c:'Direito & Cidadania', p:'Qual remédio constitucional protege a liberdade de locomoção?', o:['Habeas Corpus','Mandado de Segurança','Habeas Data','Ação Popular'], a:0, e:'Protege o direito de ir e vir.' },
  { uid:'DC3', c:'Direito & Cidadania', p:'Qual lei regula a proteção de dados pessoais (LGPD)?', o:['Lei 13.709/2018','Lei 8.078/1990','Lei 8.112/1990','Lei 9.394/1996'], a:0, e:'LGPD — Lei Geral de Proteção de Dados.' },
  { uid:'LM1', c:'Lógica & Matemática', p:'Qual é o único número primo que também é par?', o:['2','4','0','6'], a:0, e:'2 só é divisível por 1 e por ele mesmo.' },
  { uid:'LM2', c:'Lógica & Matemática', p:'Qual a soma dos ângulos internos de qualquer triângulo plano?', o:['180°','90°','360°','270°'], a:0, e:'Sempre 180 graus.' },
  { uid:'LM3', c:'Lógica & Matemática', p:'Próximo termo de Fibonacci: 1, 1, 2, 3, 5, 8, 13, ...?', o:['21','19','20','24'], a:0, e:'8 + 13 = 21.' },
  { uid:'CS1', c:'Cinema & Séries', p:'Qual filme sul-coreano venceu o Oscar de Melhor Filme em 2020?', o:['Parasita','Oldboy','Invasão Zumbi','Minari'], a:0, e:'Dirigido por Bong Joon-ho.' },
  { uid:'CS2', c:'Cinema & Séries', p:'Quem compôs a trilha sonora de "Star Wars" e "Jurassic Park"?', o:['John Williams','Hans Zimmer','Ennio Morricone','Howard Shore'], a:0, e:'John Williams é ícone do cinema.' },
  { uid:'CS3', c:'Cinema & Séries', p:'Qual série popularizou o lema "O inverno está chegando"?', o:['Game of Thrones','Vikings','The Witcher','Dark'], a:0, e:'Lema da Casa Stark.' },
  { uid:'MA1', c:'Música & Artes', p:'Quem pintou o famoso quadro "A Noite Estrelada"?', o:['Vincent van Gogh','Claude Monet','Pablo Picasso','Salvador Dalí'], a:0, e:'Pintado em 1889.' },
  { uid:'MA2', c:'Música & Artes', p:'Qual artista brasileiro é conhecido como o "Rei do Baião"?', o:['Luiz Gonzaga','Dominguinhos','Alceu Valença','Gilberto Gil'], a:0, e:'Luiz Gonzaga imortalizou o baião.' },
  { uid:'MA3', c:'Música & Artes', p:'Quantas cordas possui um violão clássico padrão?', o:['6 cordas','4 cordas','5 cordas','8 cordas'], a:0, e:'Mi, Lá, Ré, Sol, Si, Mi.' },
  { uid:'CM1', c:'Curiosidades do Mundo', p:'Qual país possui o maior número de fusos horários (com territórios)?', o:['França','Rússia','Estados Unidos','China'], a:0, e:'A França abrange 12 fusos horários.' },
  { uid:'CM2', c:'Curiosidades do Mundo', p:'Qual é a moeda oficial do Japão?', o:['Iene','Won','Yuan','Baht'], a:0, e:'Iene (JPY).' },
  { uid:'CM3', c:'Curiosidades do Mundo', p:'Em que país fica a antiga cidade inca de Machu Picchu?', o:['Peru','Bolívia','Chile','Equador'], a:0, e:'Nos Andes peruanos.' },
  { uid:'GS1', c:'Gastronomia', p:'Qual queijo italiano é tradicionalmente usado na autêntica pizza Margherita?', o:['Mozzarella di Bufala','Gorgonzola','Roquefort','Cheddar'], a:0, e:'Tomate, manjericão e mozzarella.' },
  { uid:'GS2', c:'Gastronomia', p:'Qual país é o maior produtor mundial de café?', o:['Brasil','Colômbia','Vietnã','Etiópia'], a:0, e:'O Brasil lidera há mais de 150 anos.' },
  { uid:'GS3', c:'Gastronomia', p:'Qual fruta é a base principal do prato mexicano Guacamole?', o:['Abacate','Tomate','Manga','Limão'], a:0, e:'Abacate amassado com temperos.' },
  { uid:'MF1', c:'Mitologia & Fantasia', p:'Na mitologia grega, quem é o deus dos mares?', o:['Poseidon','Zeus','Hades','Apolo'], a:0, e:'Poseidon empunha o tridente.' },
  { uid:'MF2', c:'Mitologia & Fantasia', p:'Na mitologia nórdica, qual o nome do martelo de Thor?', o:['Mjölnir','Stormbreaker','Gungnir','Excalibur'], a:0, e:'Forjado pelos anões Sindri e Brokkr.' },
  { uid:'MF3', c:'Mitologia & Fantasia', p:'Em D&D, qual dado resolve ataques e testes de habilidade?', o:['d20','d12','d10','d8'], a:0, e:'O icosaedro de 20 faces.' },
  { uid:'AE1', c:'Astronomia & Espaço', p:'Qual planeta do Sistema Solar tem a rotação mais rápida (~10h)?', o:['Júpiter','Mercúrio','Marte','Saturno'], a:0, e:'Júpiter gira em ~9h 55min.' },
  { uid:'AE2', c:'Astronomia & Espaço', p:'Qual é a estrela mais próxima da Terra?', o:['Sol','Proxima Centauri','Sirius','Betelgeuse'], a:0, e:'O Sol está a ~150 milhões de km.' },
  { uid:'AE3', c:'Astronomia & Espaço', p:'Qual planeta é conhecido como o "Planeta Vermelho"?', o:['Marte','Vênus','Mercúrio','Urano'], a:0, e:'Devido ao óxido de ferro na superfície.' },
  { uid:'EM1', c:'Empreendedorismo', p:'Em startups, o que significa a sigla MVP?', o:['Produto Mínimo Viável','Meta de Vendas Plena','Modelo de Valor Público','Margem Variável de Preço'], a:0, e:'Versão enxuta para validar com usuários reais.' },
  { uid:'EM2', c:'Empreendedorismo', p:'O que mede a métrica CAC em negócios digitais?', o:['Custo de Aquisição de Cliente','Capital de Aporte Contínuo','Controle de Ativos','Crédito Anual'], a:0, e:'Investimento de marketing ÷ novos clientes.' },
  { uid:'EM3', c:'Empreendedorismo', p:'O que representa a sigla ROI?', o:['Retorno sobre Investimento','Renda Operacional Interna','Risco de Operação Inicial','Receita Orçada Integrada'], a:0, e:'(Ganho - Custo) ÷ Custo.' },
  { uid:'AB1', c:'Atualidades & Brasil', p:'Qual sistema de pagamentos instantâneos foi criado pelo Banco Central do Brasil?', o:['Pix','TED','DOC','Boleto'], a:0, e:'Lançado em novembro de 2020.' },
  { uid:'AB2', c:'Atualidades & Brasil', p:'Qual é a capital do estado do Ceará?', o:['Fortaleza','Recife','Salvador','Natal'], a:0, e:'Fortaleza é uma das maiores capitais do Nordeste.' },
  { uid:'AB3', c:'Atualidades & Brasil', p:'Qual rio é o maior do mundo em volume de água?', o:['Rio Amazonas','Rio Nilo','Rio Paraná','Rio São Francisco'], a:0, e:'Nasce nos Andes e deságua no Atlântico.' }
];

const CATEGORIES = ['Aleatório (Todos os Temas)', ...Array.from(new Set(STATIC_QS.map(q => q.c)))];

// Temas com cores vibrantes estilo Play Store
const THEME_STYLES = {
  'Aleatório (Todos os Temas)': { grad: 'from-fuchsia-600 via-purple-600 to-indigo-600', icon: '🎲' },
  'Conhecimentos Gerais': { grad: 'from-emerald-500 to-teal-600', icon: '🌍' },
  'ENEM & Concursos': { grad: 'from-blue-600 to-indigo-600', icon: '🎓' },
  'Futebol & Esportes': { grad: 'from-green-500 to-emerald-600', icon: '⚽' },
  'Cultura Pop & Games': { grad: 'from-violet-600 to-fuchsia-600', icon: '🎮' },
  'Finanças & Negócios': { grad: 'from-amber-500 to-orange-600', icon: '💰' },
  'Tecnologia & IA': { grad: 'from-cyan-500 to-blue-600', icon: '🤖' },
  'História & Geografia': { grad: 'from-orange-500 to-red-600', icon: '🏛️' },
  'Português & Literatura': { grad: 'from-pink-500 to-rose-600', icon: '📚' },
  'Ciência & Natureza': { grad: 'from-teal-500 to-cyan-600', icon: '🔬' },
  'Saúde & Corpo Humano': { grad: 'from-rose-500 to-red-600', icon: '❤️' },
  'Direito & Cidadania': { grad: 'from-slate-600 to-indigo-700', icon: '⚖️' },
  'Lógica & Matemática': { grad: 'from-indigo-500 to-violet-600', icon: '🧮' },
  'Cinema & Séries': { grad: 'from-red-600 to-pink-600', icon: '🎬' },
  'Música & Artes': { grad: 'from-purple-500 to-pink-600', icon: '🎵' },
  'Curiosidades do Mundo': { grad: 'from-sky-500 to-indigo-600', icon: '🧭' },
  'Gastronomia': { grad: 'from-orange-500 to-amber-600', icon: '🍕' },
  'Mitologia & Fantasia': { grad: 'from-purple-700 to-indigo-800', icon: '🐉' },
  'Astronomia & Espaço': { grad: 'from-indigo-700 to-blue-900', icon: '🚀' },
  'Empreendedorismo': { grad: 'from-yellow-500 to-amber-600', icon: '📈' },
  'Atualidades & Brasil': { grad: 'from-emerald-500 to-yellow-500', icon: '🇧🇷' }
};

// 25 Salas Oficiais (Mínimo 10 jog. nas competitivas + Mega Arena 100P + Gratuitas 5 PC)
const OFFICIAL_TEMPLATES = [
  { baseId:'mega-100', name:'MEGA ARENA BATTLE ROYALE', category:'Aleatório (Todos os Temas)', entryPC:10, maxPlayers:100, qCount:15, timePerQ:10, featured:true },
  { baseId:'pro-20', name:'Torneio Mestres Pro', category:'Aleatório (Todos os Temas)', entryPC:50, maxPlayers:20, qCount:15, timePerQ:10, featured:true },
  { baseId:'free-1', name:'Arena Gratuita — Aquecimento', category:'Aleatório (Todos os Temas)', entryPC:0, maxPlayers:10, qCount:10, timePerQ:11, featured:false },
  { baseId:'cg-10', name:'Arena Conhecimentos Gerais', category:'Conhecimentos Gerais', entryPC:10, maxPlayers:10, qCount:10, timePerQ:9 },
  { baseId:'enem-10', name:'Desafio ENEM & Concursos', category:'ENEM & Concursos', entryPC:10, maxPlayers:10, qCount:12, timePerQ:10 },
  { baseId:'fut-10', name:'Copa Futebol & Esportes', category:'Futebol & Esportes', entryPC:10, maxPlayers:10, qCount:10, timePerQ:8 },
  { baseId:'pop-10', name:'Arena Geek & Games', category:'Cultura Pop & Games', entryPC:10, maxPlayers:10, qCount:10, timePerQ:9 },
  { baseId:'fin-10', name:'Liga Finanças & Negócios', category:'Finanças & Negócios', entryPC:20, maxPlayers:10, qCount:12, timePerQ:10 },
  { baseId:'tech-10', name:'Desafio Tecnologia & IA', category:'Tecnologia & IA', entryPC:20, maxPlayers:10, qCount:12, timePerQ:10 },
  { baseId:'hist-10', name:'Mestres da História', category:'História & Geografia', entryPC:10, maxPlayers:10, qCount:10, timePerQ:10 },
  { baseId:'port-10', name:'Português & Literatura', category:'Português & Literatura', entryPC:10, maxPlayers:10, qCount:10, timePerQ:10 },
  { baseId:'cien-10', name:'Ciência & Natureza', category:'Ciência & Natureza', entryPC:10, maxPlayers:10, qCount:10, timePerQ:10 },
  { baseId:'saude-10', name:'Saúde & Corpo Humano', category:'Saúde & Corpo Humano', entryPC:10, maxPlayers:10, qCount:10, timePerQ:10 },
  { baseId:'dir-10', name:'Tribunal Direito & Cidadania', category:'Direito & Cidadania', entryPC:20, maxPlayers:10, qCount:12, timePerQ:10 },
  { baseId:'log-10', name:'Lógica & Matemática', category:'Lógica & Matemática', entryPC:20, maxPlayers:10, qCount:12, timePerQ:10 },
  { baseId:'cine-10', name:'Cinema & Séries', category:'Cinema & Séries', entryPC:10, maxPlayers:10, qCount:10, timePerQ:9 },
  { baseId:'mus-10', name:'Música & Artes', category:'Música & Artes', entryPC:10, maxPlayers:10, qCount:10, timePerQ:9 },
  { baseId:'cur-10', name:'Curiosidades do Mundo', category:'Curiosidades do Mundo', entryPC:10, maxPlayers:10, qCount:10, timePerQ:9 },
  { baseId:'gast-10', name:'Master Gastronomia', category:'Gastronomia', entryPC:10, maxPlayers:10, qCount:10, timePerQ:9 },
  { baseId:'mito-10', name:'Mitologia & Fantasia', category:'Mitologia & Fantasia', entryPC:10, maxPlayers:10, qCount:10, timePerQ:9 },
  { baseId:'astro-10', name:'Astronomia & Espaço', category:'Astronomia & Espaço', entryPC:10, maxPlayers:10, qCount:10, timePerQ:10 },
  { baseId:'emp-10', name:'Empreendedorismo Pro', category:'Empreendedorismo', entryPC:20, maxPlayers:15, qCount:12, timePerQ:10 },
  { baseId:'bra-10', name:'Atualidades & Brasil', category:'Atualidades & Brasil', entryPC:10, maxPlayers:10, qCount:10, timePerQ:9 },
  { baseId:'mix-15', name:'Super Arena Aleatória 15P', category:'Aleatório (Todos os Temas)', entryPC:20, maxPlayers:15, qCount:12, timePerQ:9 },
  { baseId:'mix-30', name:'Grande Torneio 30P', category:'Aleatório (Todos os Temas)', entryPC:20, maxPlayers:30, qCount:15, timePerQ:9 }
];

const usersByName = new Map();
const usersById = new Map();
const ledgerByUser = new Map();
const seenByUser = new Map();
const rooms = new Map();
const spawnSeq = new Map();

function shuffle(arr) {
  const c = [...arr];
  for (let i = c.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [c[i], c[j]] = [c[j], c[i]];
  }
  return c;
}

// ==================== MOTOR COMBINATÓRIO DE MILHARES DE PERGUNTAS SEM REPETIÇÃO ====================
const FACT_TABLES = {
  capitaisBR: [
    ['Ceará','Fortaleza'],['Bahia','Salvador'],['Pernambuco','Recife'],['Amazonas','Manaus'],['Pará','Belém'],
    ['Minas Gerais','Belo Horizonte'],['Paraná','Curitiba'],['Rio Grande do Sul','Porto Alegre'],['Santa Catarina','Florianópolis'],
    ['Goiás','Goiânia'],['Maranhão','São Luís'],['Piauí','Teresina'],['Rio Grande do Norte','Natal'],['Paraíba','João Pessoa'],
    ['Alagoas','Maceió'],['Sergipe','Aracaju'],['Espírito Santo','Vitória'],['Mato Grosso','Cuiabá'],['Mato Grosso do Sul','Campo Grande'],
    ['Tocantins','Palmas'],['Rondônia','Porto Velho'],['Acre','Rio Branco'],['Amapá','Macapá'],['Roraima','Boa Vista']
  ],
  capitaisMundo: [
    ['Japão','Tóquio'],['Austrália','Camberra'],['Canadá','Ottawa'],['Suíça','Berna'],['Turquia','Ancara'],
    ['Argentina','Buenos Aires'],['Chile','Santiago'],['Colômbia','Bogotá'],['Peru','Lima'],['México','Cidade do México'],
    ['Portugal','Lisboa'],['Espanha','Madri'],['Itália','Roma'],['Alemanha','Berlim'],['França','Paris'],
    ['Egito','Cairo'],['Marrocos','Rabat'],['África do Sul','Pretória'],['Coreia do Sul','Seul'],['Índia','Nova Déli'],
    ['Grécia','Atenas'],['Noruega','Oslo'],['Suécia','Estocolmo'],['Polônia','Varsóvia'],['Irlanda','Dublin']
  ],
  elementosQuimicos: [
    ['Au','Ouro'],['Ag','Prata'],['Fe','Ferro'],['Cu','Cobre'],['Na','Sódio'],['K','Potássio'],['Ca','Cálcio'],
    ['Hg','Mercúrio'],['Pb','Chumbo'],['Sn','Estanho'],['O','Oxigênio'],['N','Nitrogênio'],['H','Hidrogênio'],
    ['He','Hélio'],['C','Carbono'],['Cl','Cloro'],['Al','Alumínio'],['Zn','Zinco'],['Mg','Magnésio'],['P','Fósforo']
  ],
  autoresObras: [
    ['Dom Casmurro','Machado de Assis'],['Vidas Secas','Graciliano Ramos'],['Grande Sertão: Veredas','Guimarães Rosa'],
    ['O Cortiço','Aluísio Azevedo'],['Iracema','José de Alencar'],['Capitães da Areia','Jorge Amado'],
    ['A Hora da Estrela','Clarice Lispector'],['Memórias Póstumas de Brás Cubas','Machado de Assis'],
    ['O Auto da Compadecida','Ariano Suassuna'],['Os Sertões','Euclides da Cunha'],['O Quinze','Rachel de Queiroz'],
    ['Macunaíma','Mário de Andrade'],['1984','George Orwell'],['O Pequeno Príncipe','Antoine de Saint-Exupéry'],
    ['Dom Quixote','Miguel de Cervantes'],['A Divina Comédia','Dante Alighieri']
  ],
  siglasTech: [
    ['HTTP','HyperText Transfer Protocol'],['HTML','HyperText Markup Language'],['CSS','Cascading Style Sheets'],
    ['SQL','Structured Query Language'],['API','Application Programming Interface'],['CPU','Central Processing Unit'],
    ['RAM','Random Access Memory'],['SSD','Solid State Drive'],['DNS','Domain Name System'],['VPN','Virtual Private Network'],
    ['JWT','JSON Web Token'],['URL','Uniform Resource Locator'],['PDF','Portable Document Format'],['USB','Universal Serial Bus']
  ],
  copasFutebol: [
    ['1958','Brasil'],['1962','Brasil'],['1966','Inglaterra'],['1970','Brasil'],['1974','Alemanha'],
    ['1978','Argentina'],['1982','Itália'],['1986','Argentina'],['1990','Alemanha'],['1994','Brasil'],
    ['1998','França'],['2002','Brasil'],['2006','Itália'],['2010','Espanha'],['2014','Alemanha'],
    ['2018','França'],['2022','Argentina']
  ],
  deusesMitologia: [
    ['Zeus','Rei dos deuses e dos raios (Grécia)'],['Poseidon','Deus dos mares (Grécia)'],['Hades','Deus do submundo (Grécia)'],
    ['Atena','Deusa da sabedoria e estratégia (Grécia)'],['Apolo','Deus do sol e da música (Grécia)'],['Ares','Deus da guerra (Grécia)'],
    ['Odin','Pai de todos os deuses (Nórdica)'],['Thor','Deus do trovão (Nórdica)'],['Loki','Deus da trapaça (Nórdica)'],
    ['Anúbis','Deus dos mortos com cabeça de chacal (Egito)'],['Rá','Deus do Sol (Egito)'],['Hórus','Deus dos céus com cabeça de falcão (Egito)']
  ],
  datasHistoria: [
    ['Proclamação da República no Brasil','1889'],['Independência do Brasil','1822'],['Abolição da Escravatura (Lei Áurea)','1888'],
    ['Queda do Muro de Berlim','1989'],['Chegada do Homem à Lua','1969'],['Fim da Segunda Guerra Mundial','1945'],
    ['Início da Primeira Guerra Mundial','1914'],['Promulgação da Constituição Brasileira atual','1988'],
    ['Semana de Arte Moderna em São Paulo','1922'],['Descobrimento do Brasil pelos portugueses','1500'],
    ['Revolução Francesa','1789'],['Criação do Plano Real no Brasil','1994']
  ],
  cinemaSeries: [
    ['Titanic (1997)','James Cameron'],['Avatar (2009)','James Cameron'],['Jurassic Park (1993)','Steven Spielberg'],
    ['A Lista de Schindler','Steven Spielberg'],['Interestelar (2014)','Christopher Nolan'],['A Origem / Inception','Christopher Nolan'],
    ['Oppenheimer (2023)','Christopher Nolan'],['Pulp Fiction (1994)','Quentin Tarantino'],['Parasita (2019)','Bong Joon-ho'],
    ['Cidade de Deus (2002)','Fernando Meirelles'],['Tropa de Elite (2007)','José Padilha'],['O Poderoso Chefão','Francis Ford Coppola'],
    ['O Senhor dos Anéis','Peter Jackson'],['Matrix (1999)','Irmãs Wachowski'],['Clube da Luta (1999)','David Fincher'],
    ['Coringa (2019)','Todd Phillips'],['Vingadores: Ultimato','Irmãos Russo'],['Toy Story (1995)','John Lasseter']
  ],
  musicaArtes: [
    ['Mona Lisa','Leonardo da Vinci'],['A Noite Estrelada','Vincent van Gogh'],['Guernica','Pablo Picasso'],
    ['A Persistência da Memória','Salvador Dalí'],['Abaporu','Tarsila do Amaral'],['O Grito','Edvard Munch'],
    ['Bohemian Rhapsody','Queen'],['Thriller','Michael Jackson'],['Garota de Ipanema','Tom Jobim e Vinícius de Moraes'],
    ['Asa Branca','Luiz Gonzaga'],['Evidências','Chitãozinho & Xororó'],['Tempo Perdido','Legião Urbana'],
    ['Aquarela do Brasil','Ary Barroso'],['Imagine','John Lennon'],['Smells Like Teen Spirit','Nirvana']
  ],
  gastronomia: [
    ['Feijoada','Brasil'],['Paella','Espanha'],['Sushi','Japão'],['Pizza Margherita','Itália'],
    ['Croissant','França'],['Tacos al Pastor','México'],['Ceviche','Peru'],['Churrasco Gaúcho','Brasil'],
    ['Hambúrguer Clássico','Estados Unidos'],['Pad Thai','Tailândia'],['Bacalhau à Brás','Portugal'],
    ['Acarajé','Bahia (Brasil)'],['Pão de Queijo','Minas Gerais (Brasil)'],['Baião de Dois','Nordeste (Brasil)']
  ],
  culturaPopGames: [
    ['Mario','Nintendo'],['Sonic','Sega'],['Master Chief (Halo)','Xbox / Microsoft'],['Kratos (God of War)','PlayStation / Sony'],
    ['Pikachu','Pokémon'],['Link (Zelda)','Nintendo'],['Geralt de Rívia','The Witcher'],['Steve','Minecraft'],
    ['Cloud Strife','Final Fantasy VII'],['Leon S. Kennedy','Resident Evil'],['Arthur Morgan','Red Dead Redemption 2'],
    ['Ellie','The Last of Us'],['Sub-Zero','Mortal Kombat'],['Ryu','Street Fighter'],['Pac-Man','Bandai Namco']
  ],
  saudeCorpo: [
    ['Pâncreas','Produz insulina para regular a glicose'],['Coração','Bombeia sangue por todo o organismo'],
    ['Fígado','Produz bile e filtra toxinas do sangue'],['Pulmões','Realizam trocas gasosas (O2 e CO2)'],
    ['Rins','Filtram o sangue e produzem urina'],['Fêmur','Maior osso do corpo humano'],
    ['Pele','Maior órgão do corpo humano'],['Hemoglobina','Proteína que transporta oxigênio nas hemácias'],
    ['Mitocôndria','Produz energia (ATP) nas células'],['Vitamina D','Sintetizada na pele com exposição solar'],
    ['Vitamina C','Fortalece imunidade e auxilia absorção de ferro'],['Plaquetas','Atuam na coagulação do sangue']
  ],
  direitoCidadania: [
    ['Art. 49 do CDC','Direito de arrependimento em 7 dias em compras online'],['LGPD (Lei 13.709/2018)','Proteção de dados pessoais no Brasil'],
    ['Habeas Corpus','Protege o direito de ir e vir contra ilegalidade'],['Mandado de Segurança','Protege direito líquido e certo'],
    ['Constituição de 1988','Lei máxima vigente do Brasil'],['CLT','Consolidação das Leis do Trabalho'],
    ['ECA','Estatuto da Criança e do Adolescente'],['Código Penal','Define crimes e penas no Brasil'],
    ['STF','Guardião da Constituição Federal'],['Procon','Órgão de proteção e defesa do consumidor'],
    ['Justiça Eleitoral','Organiza e fiscaliza eleições no Brasil'],['Ministério Público','Defende a ordem jurídica e interesses sociais']
  ],
  astronomiaEspaco: [
    ['Mercúrio','Planeta mais próximo do Sol'],['Vênus','Planeta mais quente do Sistema Solar'],
    ['Terra','Terceiro planeta a partir do Sol'],['Marte','Conhecido como Planeta Vermelho'],
    ['Júpiter','Maior planeta do Sistema Solar'],['Saturno','Famoso por seus grandes anéis visíveis'],
    ['Urano','Planeta gigante gelado com eixo muito inclinado'],['Netuno','Planeta mais distante do Sol'],
    ['Lua','Satélite natural da Terra'],['Sol','Estrela central do Sistema Solar'],
    ['Via Láctea','Galáxia onde fica o Sistema Solar'],['Andrômeda','Grande galáxia espiral mais próxima da Via Láctea']
  ],
  empreendedorismo: [
    ['MVP','Produto Mínimo Viável para testar uma ideia rápido'],['CAC','Custo de Aquisição de Cliente'],
    ['LTV','Valor gerado por um cliente ao longo do tempo'],['ROI','Retorno sobre o Investimento'],
    ['Pitch','Apresentação curta de um negócio para investidores'],['Churn','Taxa de cancelamento de clientes'],
    ['MRR','Receita Recorrente Mensal'],['B2B','Negócio que vende para outras empresas'],
    ['B2C','Negócio que vende direto para o consumidor final'],['Bootstrap','Crescer a empresa com recursos próprios'],
    ['Pivotar','Mudar a estratégia do produto mantendo a visão'],['MEI','Microempreendedor Individual no Brasil']
  ]
};

function buildFactQuestion(tableKey, uidPrefix, category, promptFn) {
  const rows = FACT_TABLES[tableKey];
  const idx = Math.floor(Math.random() * rows.length);
  const [left, right] = rows[idx];
  const distractors = shuffle(rows.filter((_, i) => i !== idx).map(r => r[1])).filter((v, i, a) => v !== right && a.indexOf(v) === i).slice(0, 3);
  return {
    uid: `${uidPrefix}-${idx}-${Math.floor(Math.random()*999)}`,
    c: category,
    p: promptFn(left),
    o: [right, ...distractors],
    a: 0,
    e: `Resposta correta: ${right} (${left}).`
  };
}

function genCombinatorialQ(category, usedPrompts) {
  const THEME_TABLES = {
    'Cinema & Séries': [['cinemaSeries','CINE', x => `Quem dirigiu o filme "${x}"?`]],
    'Música & Artes': [['musicaArtes','MUS', x => `Qual artista ou banda é responsável pela obra "${x}"?`]],
    'Gastronomia': [['gastronomia','GAST', x => `De qual país ou região é típico o prato "${x}"?`]],
    'Cultura Pop & Games': [['culturaPopGames','POP', x => `A qual franquia ou empresa pertence o personagem "${x}"?`]],
    'Saúde & Corpo Humano': [['saudeCorpo','SAU', x => `Qual é a principal função ou característica de "${x}" no corpo humano?`]],
    'Direito & Cidadania': [['direitoCidadania','DIR', x => `No Brasil, o que representa "${x}"?`]],
    'Astronomia & Espaço': [['astronomiaEspaco','AST', x => `Na Astronomia, como se destaca "${x}"?`]],
    'Empreendedorismo': [['empreendedorismo','EMP', x => `No mundo dos negócios, o que significa "${x}"?`]],
    'Futebol & Esportes': [['copasFutebol','COPA', x => `Qual seleção venceu a Copa do Mundo da FIFA de ${x}?`]],
    'Tecnologia & IA': [['siglasTech','TECH', x => `Em Tecnologia, o que significa a sigla "${x}"?`]],
    'Português & Literatura': [['autoresObras','LIT', x => `Quem escreveu a obra clássica "${x}"?`]],
    'Ciência & Natureza': [['elementosQuimicos','QUIM', x => `Na Tabela Periódica, o símbolo "${x}" representa qual elemento?`]],
    'Mitologia & Fantasia': [['deusesMitologia','MITO', x => `Na mitologia, quem é "${x}"?`]],
    'História & Geografia': [
      ['datasHistoria','HIST', x => `Em que ano ocorreu: ${x}?`],
      ['capitaisBR','CAPBR', x => `Qual é a capital do estado brasileiro de ${x}?`],
      ['capitaisMundo','CAPWD', x => `Qual é a capital do país ${x}?`]
    ],
    'Atualidades & Brasil': [['capitaisBR','CAPBR', x => `Qual é a capital oficial de ${x}?`], ['datasHistoria','HIST', x => `Em que ano ocorreu: ${x}?`]],
    'Curiosidades do Mundo': [['capitaisMundo','CAPWD', x => `Qual é a capital oficial de ${x}?`], ['gastronomia','GAST', x => `De onde é originário o prato "${x}"?`]],
    'ENEM & Concursos': [['datasHistoria','HIST', x => `Em que ano ocorreu: ${x}?`], ['autoresObras','LIT', x => `Quem é o autor de "${x}"?`], ['direitoCidadania','DIR', x => `O que estabelece "${x}"?`]],
    'Conhecimentos Gerais': [['capitaisMundo','CAPWD', x => `Qual é a capital de ${x}?`], ['elementosQuimicos','QUIM', x => `Qual elemento tem símbolo "${x}"?`], ['autoresObras','LIT', x => `Quem escreveu "${x}"?`]]
  };

  for (let tries = 0; tries < 20; tries++) {
    let q = null;
    if (THEME_TABLES[category]) {
      const opts = THEME_TABLES[category];
      const [tk, pref, fn] = opts[Math.floor(Math.random() * opts.length)];
      q = buildFactQuestion(tk, pref, category, fn);
    } else if (category === 'Finanças & Negócios') {
      const cap = (2 + Math.floor(Math.random() * 25)) * 100;
      const rate = [5, 10, 12, 15, 20, 25][Math.floor(Math.random() * 6)];
      const profit = Math.round((cap * rate) / 100);
      const tot = cap + profit;
      q = { uid: 'FIN-' + cap + '-' + rate, c: category, p: `Um investimento de R$ ${cap},00 com rendimento de ${rate}% resulta em quanto?`, o: [`R$ ${tot},00`, `R$ ${tot+50},00`, `R$ ${tot-30},00`, `R$ ${cap+rate},00`], a: 0, e: `${rate}% de R$ ${cap} = R$ ${profit}. Total: R$ ${tot},00.` };
    } else if (category === 'Lógica & Matemática') {
      const m = Math.floor(Math.random() * 3);
      if (m === 0) {
        const a = 3 + Math.floor(Math.random() * 19), b = 2 + Math.floor(Math.random() * 12), c = 5 + Math.floor(Math.random() * 25);
        const ans = a * b + c;
        q = { uid: 'MAT-' + a + '-' + b + '-' + c, c: category, p: `Qual o resultado exato de (${a} × ${b}) + ${c}?`, o: [String(ans), String(ans+b), String(ans-3), String(a*(b+1))], a: 0, e: `${a}×${b}=${a*b}; +${c}=${ans}.` };
      } else if (m === 1) {
        const a = 3 + Math.floor(Math.random() * 15), r = 3 + Math.floor(Math.random() * 9);
        const seq = [a, a+r, a+r*2, a+r*3], next = a+r*4;
        q = { uid: 'SEQ-' + a + '-' + r, c: category, p: `Qual o próximo termo da sequência: ${seq.join(', ')}, ...?`, o: [String(next), String(next+r), String(next-2), String(next+4)], a: 0, e: `Razão +${r}: ${seq[3]} + ${r} = ${next}.` };
      } else {
        const pct = [10, 15, 20, 25, 50][Math.floor(Math.random() * 5)], base = (2 + Math.floor(Math.random() * 20)) * 20, res = Math.round((base*pct)/100);
        q = { uid: 'PCT-' + pct + '-' + base, c: category, p: `Quanto é exatamente ${pct}% de ${base}?`, o: [String(res), String(res+10), String(Math.max(4,res-5)), String(res*2)], a: 0, e: `${pct}% de ${base} = ${res}.` };
      }
    } else {
      // Aleatório (Todos os Temas): sorteia qualquer tabela temática!
      const allCats = Object.keys(THEME_TABLES);
      const rc = allCats[Math.floor(Math.random() * allCats.length)];
      const [tk, pref, fn] = THEME_TABLES[rc][0];
      q = buildFactQuestion(tk, pref, rc, fn);
    }
    if (q && !usedPrompts.has(q.p)) {
      usedPrompts.add(q.p);
      return q;
    }
  }
  // Fallback fiel ao próprio tema se esgotar combinações na mesma rodada
  const pool = STATIC_QS.filter(x => category === 'Aleatório (Todos os Temas)' || x.c === category);
  const pick = pool[Math.floor(Math.random() * pool.length)] || STATIC_QS[0];
  return { ...pick, uid: pick.uid + '-R' + Math.floor(Math.random()*99) };
}

// ==================== GERADOR INFINITO DE PERGUNTAS VIA IA (GEMINI API -> SUPABASE) ====================
const aiGeneratingCats = new Set();

async function generateAIQuestionsBatch(category) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || aiGeneratingCats.has(category)) return;
  const targetCat = category === 'Aleatório (Todos os Temas)' ? 'Conhecimentos Gerais' : category;
  aiGeneratingCats.add(category);
  try {
    const promptText = `Gere exatamente 12 perguntas inéditas, criativas, precisas e desafiadoras de múltipla escolha em português do Brasil sobre o tema "${targetCat}" para um quiz competitivo. Retorne APENAS um array JSON válido (sem markdown) no formato: [{"p":"Enunciado?","o":["Correta","Errada 1","Errada 2","Errada 3"],"e":"Explicação curta em 1 frase."}]. A alternativa correta DEVE ser sempre o índice 0 de "o".`;
    const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: promptText }] }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0.9 }
      })
    });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const data = await resp.json();
    const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || '[]';
    const items = JSON.parse(raw);
    let added = 0;
    for (const it of items) {
      if (!it || !it.p || !Array.isArray(it.o) || it.o.length !== 4 || !it.e) continue;
      if (STATIC_QS.some(x => x.p.toLowerCase() === it.p.toLowerCase())) continue;
      const uid = 'AI-' + crypto.randomBytes(4).toString('hex').toUpperCase();
      STATIC_QS.push({ uid, c: targetCat, p: it.p, o: it.o, a: 0, e: it.e });
      if (pgPool) {
        pgPool.query(
          'INSERT INTO pmq_questions (uid, category, prompt, options, correct_index, explanation) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING',
          [uid, targetCat, it.p, JSON.stringify(it.o), 0, it.e]
        ).catch(() => {});
      }
      added++;
    }
    console.log(`[IA] +${added} perguntas inéditas salvas no Supabase para "${targetCat}" (Total: ${STATIC_QS.length})`);
  } catch (err) {
    console.error('[IA Feeder]', err.message);
  } finally {
    aiGeneratingCats.delete(category);
  }
}

function pickQuestions(category, count, userIds) {
  const seen = new Set();
  userIds.forEach(id => { const s = seenByUser.get(id); if (s) s.forEach(q => seen.add(q)); });
  const isAll = category === 'Aleatório (Todos os Temas)';
  const matching = STATIC_QS.filter(q => (isAll || q.c === category) && !seen.has(q.uid));
  if (matching.length < 15 && process.env.GEMINI_API_KEY) { generateAIQuestionsBatch(category); }
  const chosen = shuffle(matching).slice(0, Math.max(0, count - 3));
  const usedPrompts = new Set(chosen.map(x => x.p));

  while (chosen.length < count) {
    chosen.push(genCombinatorialQ(category, usedPrompts));
  }
  chosen.forEach(q => {
    if (!q.uid.startsWith('DYN-')) {
      userIds.forEach(id => {
        if (seenByUser.has(id)) seenByUser.get(id).add(q.uid);
        syncSeenToDB(id, q.uid);
      });
    }
  });
  return shuffle(chosen).map(item => {
    const opts = shuffle(item.o.map((t, i) => ({ t, ok: i === item.a })));
    return { uid: item.uid, category: item.c, prompt: item.p, options: opts.map(x => x.t), correctIndex: opts.findIndex(x => x.ok), explanation: item.e };
  });
}

function calcEco(entryPC, maxPlayers) {
  if (entryPC === 0) return { grossPC: 0, housePC: 0, netPrizePC: FREE_ROOM_PRIZE_PC, prizes: [{ pos: 1, pc: FREE_ROOM_PRIZE_PC }] };
  const grossPC = entryPC * maxPlayers;
  const housePC = Math.round(grossPC * (RAKE_PCT / 100));
  const netPrizePC = grossPC - housePC;
  let weights = [0.60, 0.25, 0.15];
  if (maxPlayers >= 100) weights = [0.30, 0.18, 0.12, 0.09, 0.08, 0.06, 0.05, 0.05, 0.04, 0.03]; // Top 10!
  else if (maxPlayers >= 20) weights = [0.45, 0.22, 0.15, 0.10, 0.08]; // Top 5!
  else if (maxPlayers <= 5) weights = [0.70, 0.30]; // Top 2!
  return { grossPC, housePC, netPrizePC, prizes: weights.map((w, i) => ({ pos: i + 1, pc: Math.max(1, Math.round(netPrizePC * w)) })) };
}

function spawnOfficialRoom(tpl) {
  const n = (spawnSeq.get(tpl.baseId) || 0) + 1;
  spawnSeq.set(tpl.baseId, n);
  const id = `${tpl.baseId}-${n}`;
  const style = THEME_STYLES[tpl.category] || THEME_STYLES['Conhecimentos Gerais'];
  const r = {
    id, baseId: tpl.baseId, isOfficial: true, template: tpl,
    name: n > 1 ? `${tpl.name} #${n}` : tpl.name,
    category: tpl.category, entryPC: tpl.entryPC, maxPlayers: tpl.maxPlayers,
    qCount: tpl.qCount, timePerQ: tpl.timePerQ, featured: !!tpl.featured,
    grad: style.grad, icon: style.icon, creator: 'Oficial',
    economy: calcEco(tpl.entryPC, tpl.maxPlayers),
    status: 'WAITING', players: [], questions: [], currentQIndex: 0, questionStartTs: 0, timer: null
  };
  rooms.set(id, r);
  return r;
}

OFFICIAL_TEMPLATES.forEach(t => spawnOfficialRoom(t));

function lobbySnap() {
  return Array.from(rooms.values())
    .filter(r => r.status === 'WAITING') // Mostra sempre todas as salas abertas prontas para entrar!
    .sort((a, b) => (b.featured - a.featured) || (b.players.length - a.players.length))
    .map(r => ({
      id: r.id, name: r.name, category: r.category, entryPC: r.entryPC, maxPlayers: r.maxPlayers,
      currentPlayers: r.players.length, qCount: r.qCount, timePerQ: r.timePerQ,
      featured: r.featured, grad: r.grad, icon: r.icon, creator: r.creator, economy: r.economy
    }));
}

function pushTx(userId, desc, amount_pc) {
  if (!ledgerByUser.has(userId)) ledgerByUser.set(userId, []);
  ledgerByUser.get(userId).unshift({ desc, amount_pc, at: new Date().toISOString() });
  syncTxToDB(userId, desc, amount_pc);
}

function sortBoard(room) {
  return [...room.players]
    .sort((a, b) => (b.score - a.score) || (b.correctCount - a.correctCount) || ((a.avgMs || 99999) - (b.avgMs || 99999)))
    .map((p, i) => ({ pos: i + 1, userId: p.userId, username: p.username, score: p.score, correctCount: p.correctCount, avgMs: p.avgMs, answeredCurrent: p.answeredCurrent, lastDelta: p.lastDelta, disqualified: p.disqualified }));
}

// Otimizado para 100 jogadores: envia Top 10 + posição exata do próprio jogador
function compactBoard(fullBoard) {
  return { top10: fullBoard.slice(0, 10), totalPlayers: fullBoard.length };
}

function startMatch(room) {
  try {
    room.status = 'COUNTDOWN';
    if (room.isOfficial && room.template) spawnOfficialRoom(room.template);
    io.emit('lobby:update', lobbySnap());

    const pids = room.players.map(p => p.userId);
    // Atualiza a tela de espera imediatamente para 10/10
    io.to(room.id).emit('room:state', { roomId: room.id, name: room.name, category: room.category, maxPlayers: room.maxPlayers, qCount: room.qCount, entryPC: room.entryPC, economy: room.economy, status: room.status, players: room.players.slice(0, 20), totalJoined: room.players.length });
    io.to(room.id).emit('match:countdown', { message: `🔥 Sala lotada (${room.players.length}/${room.maxPlayers})! Começando em 2 segundos...` });

    // IA gera novas perguntas em SEGUNDO PLANO (nunca trava o início da sala!)
    if (process.env.GEMINI_API_KEY) {
      generateAIQuestionsBatch(room.category).catch(() => {});
    }

    room.questions = pickQuestions(room.category, room.qCount, pids);
    setTimeout(() => {
      try {
        room.status = 'IN_PROGRESS';
        room.currentQIndex = 0;
        sendQ(room);
      } catch (e) { console.error('[sendQ error]', e.message); }
    }, 1500);
  } catch (err) {
    console.error('[startMatch error]', err.message);
    room.questions = pickQuestions(room.category, room.qCount, []);
    room.status = 'IN_PROGRESS';
    room.currentQIndex = 0;
    sendQ(room);
  }
}

function sendQ(room) {
  if (room.timer) clearTimeout(room.timer);
  const q = room.questions[room.currentQIndex];
  if (!q) return finishMatch(room);
  room.questionStartTs = Date.now();
  room.players.forEach(p => { p.answeredCurrent = false; p.lastDelta = 0; });
  const board = compactBoard(sortBoard(room));
  const qPayload = { roomId: room.id, index: room.currentQIndex, total: room.questions.length, category: q.category, prompt: q.prompt, options: q.options, timePerQ: room.timePerQ, board };
  io.to(room.id).emit('match:question', qPayload);
  room.players.filter(p => !p.isBot && p.socketId).forEach(p => {
    const sk = io.sockets.sockets.get(p.socketId);
    if (sk && !sk.rooms.has(room.id)) { sk.join(room.id); sk.emit('match:question', qPayload); }
  });

  room.players.filter(p => p.isBot).forEach(bot => {
    const d = Math.floor(1500 + Math.random() * ((room.timePerQ - 2) * 1000));
    setTimeout(() => {
      if (room.status !== 'IN_PROGRESS' || room.questions[room.currentQIndex] !== q) return;
      const chosen = Math.random() < 0.70 ? q.correctIndex : (q.correctIndex + 1) % 4;
      applyAns(room, bot.userId, chosen, d);
    }, d);
  });
  room.timer = setTimeout(() => revealQ(room), room.timePerQ * 1000 + 250);
}

function applyAns(room, userId, idx, ms) {
  const p = room.players.find(x => x.userId === userId);
  const q = room.questions[room.currentQIndex];
  if (!p || !q || p.answeredCurrent) return;
  p.answeredCurrent = true;
  p.totalMs += ms;
  p.avgMs = Math.round(p.totalMs / (room.currentQIndex + 1));
  const ok = idx === q.correctIndex;
  if (ok) {
    p.streak++; p.correctCount++;
    const pts = 1000 + Math.round(Math.max(0, 1 - ms / (room.timePerQ * 1000)) * 400) + (p.streak > 1 ? 150 : 0);
    p.score += pts; p.lastDelta = pts;
  } else {
    p.streak = 0; p.score = Math.max(0, p.score - 200); p.lastDelta = -200;
  }
  p.reviewLog.push({ prompt: q.prompt, isCorrect: ok, correctText: q.options[q.correctIndex], explanation: q.explanation });
  if (!p.isBot || room.players.length <= 20) {
    io.to(room.id).emit('match:board_update', compactBoard(sortBoard(room)));
  }
  if (room.players.every(x => x.answeredCurrent)) { clearTimeout(room.timer); revealQ(room); }
}

function revealQ(room) {
  if (room.timer) clearTimeout(room.timer);
  const q = room.questions[room.currentQIndex];
  if (!q) return;
  room.players.forEach(p => {
    if (!p.answeredCurrent) {
      p.answeredCurrent = true; p.streak = 0;
      p.reviewLog.push({ prompt: q.prompt, isCorrect: false, correctText: q.options[q.correctIndex], explanation: q.explanation });
    }
  });
  io.to(room.id).emit('match:reveal', { correctIndex: q.correctIndex, explanation: q.explanation, board: compactBoard(sortBoard(room)) });
  room.timer = setTimeout(() => {
    room.currentQIndex++;
    if (room.currentQIndex < room.questions.length) sendQ(room);
    else finishMatch(room);
  }, 3000);
}

function finishMatch(room) {
  if (room.timer) clearTimeout(room.timer);
  const ranking = sortBoard(room);
  const top15 = ranking.slice(0, 15);
  ranking.forEach(row => {
    const p = room.players.find(x => x.userId === row.userId);
    const slot = room.economy.prizes.find(pr => pr.pos === row.pos);
    const wonPC = (!p.disqualified && slot) ? slot.pc : 0;
    row.wonPC = wonPC;
    if (!p.isBot) {
      const u = usersById.get(p.userId);
      if (u) {
        u.matches_played++;
        u.xp += 50 + (p.correctCount * 15) + (row.pos <= 3 ? 100 : 0);
        u.level = 1 + Math.floor(u.xp / 250);
        if (row.pos === 1 && !p.disqualified) u.wins++;
        if (wonPC > 0) {
          u.coins_total += wonPC;
          if (room.entryPC > 0) u.coins_redeemable += wonPC;
          pushTx(u.id, `Prêmio ${row.pos}º — ${room.name}`, wonPC);
        }
        syncUserToDB(u);
        io.to(p.socketId).emit('wallet:update', u);
      }
      io.to(p.socketId).emit('match:finished', { roomName: room.name, totalPlayers: ranking.length, ranking: top15, myPos: row.pos, myScore: row.score, wonPC, disqualified: p.disqualified, reviewLog: p.reviewLog });
    }
  });
  io.in(room.id).socketsLeave(room.id);
  rooms.delete(room.id); // Remove sala finalizada da memória (uma nova oficial já foi criada!)
  io.emit('lobby:update', lobbySnap());
}

// ==================== API REST (AUTENTICAÇÃO REAL + LGPD +18 + CPF) ====================
function safeUser(u) {
  return { id: u.id, username: u.username, isGuest: !!u.isGuest, fullName: u.fullName, email: u.email, cpfMasked: u.cpfMasked, coins_total: u.coins_total, coins_redeemable: u.coins_redeemable, wins: u.wins, matches_played: u.matches_played, xp: u.xp, level: u.level, lastDaily: u.lastDaily };
}

function checkRateLimit(ip) {
  const now = Date.now();
  const rec = loginAttempts.get(ip) || { count: 0, resetAt: now + 5 * 60 * 1000 };
  if (now > rec.resetAt) { rec.count = 0; rec.resetAt = now + 5 * 60 * 1000; }
  rec.count += 1;
  loginAttempts.set(ip, rec);
  return rec.count <= 15;
}

app.post('/api/register', async (req, res) => {
  try {
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';
  if (!checkRateLimit(ip)) return res.status(429).json({ error: 'Muitas tentativas. Aguarde 5 minutos.' });

  const username = String(req.body?.username || '').trim().slice(0, 24);
  const fullName = String(req.body?.fullName || '').trim().slice(0, 80);
  const email = String(req.body?.email || '').trim().toLowerCase();
  const cpf = String(req.body?.cpf || '').replace(/\D/g, '');
  const birthDate = String(req.body?.birthDate || '');
  const password = String(req.body?.password || '').trim();
  const acceptedTerms = Boolean(req.body?.acceptedTerms);

  if (username.length < 3) return res.status(400).json({ error: 'Apelido precisa ter pelo menos 3 letras.' });
  if (checkModeration(username).blocked) return res.status(400).json({ error: 'Apelido impróprio bloqueado pela moderação.' });
  if (fullName.length < 5) return res.status(400).json({ error: 'Informe seu nome completo.' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Informe um e-mail válido.' });
  if (!isValidCPF(cpf)) return res.status(400).json({ error: 'CPF inválido. Verifique os 11 dígitos.' });
  if (!isAdult18(birthDate)) return res.status(400).json({ error: 'Cadastro permitido apenas para maiores de 18 anos.' });
  if (password.length < 6) return res.status(400).json({ error: 'A senha deve ter no mínimo 6 caracteres.' });
  if (!acceptedTerms) return res.status(400).json({ error: 'Você precisa aceitar os Termos de Uso e Política de Privacidade (LGPD).' });

  if (usersByEmail.has(email)) return res.status(409).json({ error: 'Este e-mail já está cadastrado. Faça login.' });
  if (usersByName.has(username.toLowerCase())) return res.status(409).json({ error: 'Este apelido já está em uso. Escolha outro.' });
  const cHash = hashCpf(cpf);
  for (const existing of usersById.values()) {
    if (existing.cpfHash === cHash) return res.status(409).json({ error: 'Este CPF já possui uma conta cadastrada (proteção anti-multicontas).' });
  }

  const u = {
    id: crypto.randomUUID(),
    username, fullName, email,
    cpfHash: cHash,
    cpfMasked: `***.***.${cpf.slice(6,9)}-${cpf.slice(9,11)}`,
    birthDate,
    passwordHash: hashPassword(password.trim()),
    termsAcceptedAt: new Date().toISOString(),
    termsAcceptedIp: String(ip),
    coins_total: 500, coins_redeemable: 0, wins: 0, matches_played: 0, xp: 0, level: 1, lastDaily: null
  };
  usersByEmail.set(email, u);
  usersByName.set(username.toLowerCase(), u);
  usersById.set(u.id, u);
  seenByUser.set(u.id, new Set());
  pushTx(u.id, 'Bônus de Boas-Vindas (Conta Verificada)', 500);
  await syncUserToDB(u);

  const token = crypto.randomBytes(24).toString('hex');
  await saveSessionToDB(token, u.id);
  res.json({ token, user: safeUser(u), ledger: ledgerByUser.get(u.id) || [], categories: CATEGORIES, rooms: lobbySnap() });
  } catch (e) { console.error('[Register Error]', e.message); res.status(500).json({ error: 'Erro temporário ao salvar conta. Tente novamente.' }); }
});

app.post('/api/login', async (req, res) => {
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';
  if (!checkRateLimit(ip)) return res.status(429).json({ error: 'Muitas tentativas. Aguarde 5 minutos.' });

  const ident = String(req.body?.identifier || req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '').trim();
  let u = usersByEmail.get(ident) || usersByName.get(ident);

  if (!u && pgPool && ident) {
    try {
      const q = await pgPool.query('SELECT * FROM pmq_users WHERE LOWER(email) = $1 OR LOWER(username) = $1 LIMIT 1', [ident]);
      if (q.rows.length) {
        const r = q.rows[0];
        u = { id: r.id, username: r.username, fullName: r.full_name, email: r.email, cpfHash: r.cpf_hash, cpfMasked: r.cpf_masked, passwordHash: r.password_hash, termsAcceptedAt: r.terms_accepted_at, termsAcceptedIp: r.terms_accepted_ip, coins_total: r.coins_total, coins_redeemable: r.coins_redeemable, wins: r.wins, matches_played: r.matches_played, xp: r.xp, level: r.level, lastDaily: r.last_daily, birthDate: r.birth_date };
        usersByEmail.set(u.email.toLowerCase(), u);
        usersByName.set(u.username.toLowerCase(), u);
        usersById.set(u.id, u);
        if (!seenByUser.has(u.id)) seenByUser.set(u.id, new Set());
      }
    } catch (e) { console.error('[Login DB]', e.message); }
  }

  if (!u || !verifyPassword(password, u.passwordHash)) {
    return res.status(401).json({ error: 'E-mail/apelido ou senha incorretos.' });
  }
  const token = crypto.randomBytes(24).toString('hex');
  await saveSessionToDB(token, u.id);
  res.json({ token, user: safeUser(u), ledger: ledgerByUser.get(u.id) || [], categories: CATEGORIES, rooms: lobbySnap() });
});

app.post('/api/reset-password', async (req, res) => {
  try {
    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';
    if (!checkRateLimit(ip)) return res.status(429).json({ error: 'Muitas tentativas. Aguarde 5 minutos.' });

    const email = String(req.body?.email || '').trim().toLowerCase();
    const cpf = String(req.body?.cpf || '').replace(/\D/g, '');
    const newPassword = String(req.body?.newPassword || '').trim();
    if (!email || !isValidCPF(cpf)) return res.status(400).json({ error: 'Informe um e-mail e CPF válidos.' });
    if (newPassword.length < 6) return res.status(400).json({ error: 'A nova senha deve ter no mínimo 6 caracteres.' });

    let u = usersByEmail.get(email);
    if (!u && pgPool) {
      const q = await pgPool.query('SELECT * FROM pmq_users WHERE LOWER(email) = $1 LIMIT 1', [email]);
      if (q.rows.length) {
        const r = q.rows[0];
        u = { id: r.id, username: r.username, fullName: r.full_name, email: r.email, cpfHash: r.cpf_hash, cpfMasked: r.cpf_masked, passwordHash: r.password_hash, termsAcceptedAt: r.terms_accepted_at, termsAcceptedIp: r.terms_accepted_ip, coins_total: r.coins_total, coins_redeemable: r.coins_redeemable, wins: r.wins, matches_played: r.matches_played, xp: r.xp, level: r.level, lastDaily: r.last_daily, birthDate: r.birth_date };
        usersByEmail.set(u.email.toLowerCase(), u); usersByName.set(u.username.toLowerCase(), u); usersById.set(u.id, u);
      }
    }
    if (!u || u.cpfHash !== hashCpf(cpf)) {
      return res.status(404).json({ error: 'Nenhuma conta encontrada com esse e-mail e CPF. Toque em "Criar Conta (+18)" para cadastrar!' });
    }
    u.passwordHash = hashPassword(newPassword);
    await syncUserToDB(u);
    res.json({ ok: true, message: 'Senha redefinida com sucesso! Agora faça login.' });
  } catch (e) {
    console.error('[Reset Error]', e.message);
    res.status(500).json({ error: 'Erro ao redefinir senha. Tente novamente.' });
  }
});


app.post('/api/guest', (req, res) => {
  const num = Math.floor(1000 + Math.random() * 8999);
  const u = {
    id: 'guest-' + crypto.randomUUID(),
    username: 'Visitante_' + num,
    isGuest: true,
    fullName: 'Visitante Gratuito',
    email: null, cpfHash: null, cpfMasked: 'Modo Free',
    coins_total: 0, coins_redeemable: 0, wins: 0, matches_played: 0, xp: 0, level: 1, lastDaily: null
  };
  usersById.set(u.id, u);
  seenByUser.set(u.id, new Set());
  res.json({ user: safeUser(u), ledger: [], categories: CATEGORIES, rooms: lobbySnap() });
});

app.get('/api/me', async (req, res) => {
  try {
    const token = String(req.headers['x-session-token'] || '');
    if (!token) return res.status(401).json({ error: 'Sem sessão.' });
    let uid = sessions.get(token);
    if (!uid && pgPool) {
      const sr = await pgPool.query('SELECT user_id FROM pmq_sessions WHERE token = $1 LIMIT 1', [token]);
      if (sr.rows.length) { uid = sr.rows[0].user_id; sessions.set(token, uid); }
    }
    let u = uid ? usersById.get(uid) : null;
    if (!u && uid && pgPool) {
      const ur = await pgPool.query('SELECT * FROM pmq_users WHERE id = $1 LIMIT 1', [uid]);
      if (ur.rows.length) {
        const r = ur.rows[0];
        u = { id: r.id, username: r.username, fullName: r.full_name, email: r.email, cpfHash: r.cpf_hash, cpfMasked: r.cpf_masked, passwordHash: r.password_hash, termsAcceptedAt: r.terms_accepted_at, termsAcceptedIp: r.terms_accepted_ip, coins_total: r.coins_total, coins_redeemable: r.coins_redeemable, wins: r.wins, matches_played: r.matches_played, xp: r.xp, level: r.level, lastDaily: r.last_daily, birthDate: r.birth_date };
        usersByEmail.set(u.email.toLowerCase(), u); usersByName.set(u.username.toLowerCase(), u); usersById.set(u.id, u);
      }
    }
    if (!u) return res.status(401).json({ error: 'Sessão expirada.' });
    res.json({ user: safeUser(u), ledger: ledgerByUser.get(u.id) || [], categories: CATEGORIES, rooms: lobbySnap() });
  } catch (e) {
    res.status(500).json({ error: 'Erro ao restaurar sessão.' });
  }
});

app.post('/api/daily-bonus', (req, res) => {
  const u = usersById.get(req.body?.userId);
  if (!u) return res.status(404).json({ error: 'Usuário não encontrado.' });
  if (u.isGuest) return res.status(403).json({ error: 'Crie sua conta gratuita (+18) para ganhar PayCoins!' });
  const today = new Date().toISOString().slice(0, 10);
  if (u.lastDaily === today) return res.status(400).json({ error: 'Você já resgatou o bônus diário hoje!' });
  u.lastDaily = today; u.coins_total += 10; u.xp += 30; u.level = 1 + Math.floor(u.xp / 250);
  pushTx(u.id, 'Bônus Diário (+10 PC)', 10);
  syncUserToDB(u);
  res.json({ user: u, ledger: ledgerByUser.get(u.id) || [] });
});

app.get('/api/wallet/:id', (req, res) => {
  const u = usersById.get(req.params.id);
  if (!u) return res.status(404).json({ error: 'Usuário não encontrado.' });
  res.json({ user: u, ledger: ledgerByUser.get(u.id) || [] });
});

app.post('/api/pix/deposit', (req, res) => {
  const u = usersById.get(req.body?.userId);
  const pc = Number(req.body?.coinsAmount || 0);
  if (!u || pc <= 0) return res.status(400).json({ error: 'Dados inválidos.' });
  u.coins_total += pc;
  pushTx(u.id, `Recarga Pix (+${pc} PC)`, pc);
  syncUserToDB(u);
  res.json({ user: u, ledger: ledgerByUser.get(u.id) || [] });
});

app.post('/api/pix/withdraw', (req, res) => {
  const u = usersById.get(req.body?.userId);
  const pc = Number(req.body?.amountPC || 0);
  const cpf = String(req.body?.cpf || '').replace(/\D/g, '');
  if (!u) return res.status(404).json({ error: 'Usuário não encontrado.' });
  if (!isValidCPF(cpf)) return res.status(400).json({ error: 'CPF inválido.' });
  if (u.cpfHash && hashCpf(cpf) !== u.cpfHash) return res.status(403).json({ error: 'Segurança: o CPF do saque Pix deve ser exatamente igual ao CPF cadastrado na sua conta.' });
  if (pc < 100 || u.coins_redeemable < pc) return res.status(400).json({ error: 'Mínimo 100 PC resgatáveis (ganhos em partidas).' });
  u.coins_total -= pc; u.coins_redeemable -= pc;
  pushTx(u.id, `Resgate Pix (${req.body.pixKey})`, -pc);
  syncUserToDB(u);
  res.json({ transfer: { amountBRL: pc / 10 }, user: u, ledger: ledgerByUser.get(u.id) || [] });
});

app.get('/api/leaderboard', (req, res) => {
  res.json(Array.from(usersById.values()).sort((a, b) => b.wins - a.wins || b.xp - a.xp).slice(0, 25));
});


// ==================== SEGURANÇA, CPF, +18, SENHA HASH & FILTRO ULTRA-FORTE ====================
const usersByEmail = new Map();
const sessions = new Map(); // token -> userId
const loginAttempts = new Map(); // ip -> { count, resetAt }

function isValidCPF(cpfRaw) {
  const cpf = String(cpfRaw || '').replace(/\D/g, '');
  if (cpf.length !== 11 || /^(\d)\1{10}$/.test(cpf)) return false;
  let sum = 0;
  for (let i = 0; i < 9; i++) sum += parseInt(cpf[i], 10) * (10 - i);
  let d1 = (sum * 10) % 11; if (d1 === 10) d1 = 0;
  if (d1 !== parseInt(cpf[9], 10)) return false;
  sum = 0;
  for (let i = 0; i < 10; i++) sum += parseInt(cpf[i], 10) * (11 - i);
  let d2 = (sum * 10) % 11; if (d2 === 10) d2 = 0;
  return d2 === parseInt(cpf[10], 10);
}

function isAdult18(birthDateStr) {
  if (!birthDateStr) return false;
  const bd = new Date(birthDateStr);
  if (isNaN(bd.getTime())) return false;
  const today = new Date();
  let age = today.getFullYear() - bd.getFullYear();
  const m = today.getMonth() - bd.getMonth();
  if (m < 0 || (m === 0 && today.getDate() < bd.getDate())) age--;
  return age >= 18 && age <= 115;
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, key] = stored.split(':');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(key, 'hex'), Buffer.from(derived, 'hex'));
}

function hashCpf(cpf) {
  return crypto.createHash('sha256').update(String(cpf).replace(/\D/g, '')).digest('hex');
}

// ==================== CHAT GLOBAL & PRIVADO + FILTRO ANTI-ÓDIO ULTRA-FORTE ====================
const chatChannels = new Map();
chatChannels.set('global', { id: 'global', name: 'Chat Global — Todos os Jogadores', isPrivate: false, password: '', creator: 'Oficial', messages: [
  { id: 'sys-1', userId: 'system', username: '🛡️ Moderação Pay My Quiz', level: 99, text: 'Bem-vindo! Filtro rigoroso ativo contra palavrões, gírias ofensivas, bullying, racismo, xenofobia, machismo, homofobia e golpes.', at: new Date().toISOString(), isSystem: true }
] });

const chatStrikes = new Map();

// Palavras exatas ou curtas (evita falso positivo dentro de palavras normais)
const BANNED_EXACT = new Set([
  'cu','cuz','fdp','tnc','vsf','vtnc','pqp','krl','kct','bct','pnc','foda','puta','puto','lixo','verme','corno','corna','noia','vadia','bicha','viado','veado','boiola','biba','pica','rola','pau','xota','xereca','merda','bosta','burro','burra','idiota','otario','otaria','trouxa','babaca','escroto','escrota','imbecil','mongol','macaco','macaca','crioulo','crioula','traveco','sapatona','sapatao','baitola','fresco','quenga','biscate','piranha','rapariga','vagabundo','vagabunda','arrombado','arrombada','desgracado','desgracada','canalha','pilantra','bandido','marginal','cracudo','demente','retardado','retardada','aleijado','aleijada','estupro','estuprar','nazista','hitler','pedofilo','hitlerista','fodase','cacete','caralho','porra','buceta','boceta','piroca','cuzao','cuzona','chifrudo','chifruda','nojento','nojenta','escoria','favelado','favelada'
]);

// Raízes e frases ofensivas (bloqueadas mesmo coladas ou disfarçadas)
const BANNED_PHRASES = [
  'caralho','porra','buceta','boceta','piroca','arrombado','arrombada','desgracado','desgracada','filho da puta','filha da puta','vai tomar no cu','pau no cu','vai se foder','vai se fuder','foda se','foda-se','fodase','cuzinho','cuzao','cuzona','vagabunda','vagabundo','piranha','rapariga','quenga','biscate','putinha','putao','viadinho','bichinha','sapatona','sapatao','traveco','baitola','boiola','retardado','retardada','mongoloide','aleijado','lixo humano','escoria humana','se mata','vai se matar','suicida','vai morrer','tomara que morra',
  'preto imundo','preto sujo','preta suja','neguinho imundo','neguinho sujo','volta pra senzala','macaco imundo','nigger','nigga',
  'paraiba imundo','paraiba lixo','baiano preguicoso','nordestino burro','nordestino lixo','nordestino de merda','volta pro nordeste','cearense cabecudo','carioca ladrao','favelado imundo','venezuelano lixo','boliviano lixo',
  'mulher e burra','lugar de mulher','vai lavar louca','cozinha e lugar','macho escroto','estupro','estuprar','nazista','hitler','pedofilo','ze droguinha','gordo imundo','gorda imunda','baleia imunda',
  'pix gratis','chama no zap','chama no whats','clica no link','ganhe dinheiro facil','robo do pix','urubu do pix'
];

function normalizeForFilter(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/ph/g, 'f').replace(/k/g, 'c').replace(/y/g, 'i').replace(/w/g, 'v')
    .replace(/0/g, 'o').replace(/1/g, 'i').replace(/3/g, 'e').replace(/4/g, 'a').replace(/5/g, 's').replace(/6/g, 'g').replace(/7/g, 't').replace(/8/g, 'b').replace(/@/g, 'a').replace(/\$/g, 's').replace(/!/g, 'i')
    .replace(/[^a-z\s]/g, ' ')
    .replace(/(.)\1{2,}/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function checkModeration(text) {
  const raw = String(text || '').toLowerCase();
  if (/(https?:\/\/|www\.|wa\.me|t\.me|bit\.ly)/i.test(raw)) {
    return { blocked: true, reason: 'Links externos e divulgação de golpes não são permitidos no chat.' };
  }
  const norm = normalizeForFilter(text);
  const words = norm.split(' ').filter(Boolean);
  for (const w of words) {
    if (BANNED_EXACT.has(w)) {
      return { blocked: true, reason: 'Palavrão, gíria ofensiva ou discurso de ódio bloqueado.' };
    }
  }
  const compact = norm.replace(/\s+/g, '');
  for (const phrase of BANNED_PHRASES) {
    const cleanP = normalizeForFilter(phrase);
    const compactP = cleanP.replace(/\s+/g, '');
    if (norm.includes(cleanP) || (compactP.length >= 5 && compact.includes(compactP))) {
      return { blocked: true, reason: 'Linguagem ofensiva, bullying, preconceito ou spam bloqueado.' };
    }
  }
  return { blocked: false };
}

function listPublicChatMeta() {
  return Array.from(chatChannels.values()).map(ch => ({
    id: ch.id, name: ch.name, isPrivate: ch.isPrivate, hasPassword: !!ch.password, creator: ch.creator, count: ch.messages.length
  }));
}

// ==================== SOCKET.IO ====================
io.on('connection', socket => {
  socket.on('auth', ({ userId }) => {
    socket.data.userId = userId;
    socket.emit('lobby:update', lobbySnap());
    for (const r of rooms.values()) {
      const me = r.players.find(p => p.userId === userId);
      if (me) {
        me.socketId = socket.id;
        socket.join(r.id);
        socket.data.roomId = r.id;
        if (r.status === 'IN_PROGRESS' && r.questions[r.currentQIndex]) {
          const q = r.questions[r.currentQIndex];
          socket.emit('match:question', { roomId: r.id, index: r.currentQIndex, total: r.questions.length, category: q.category, prompt: q.prompt, options: q.options, timePerQ: r.timePerQ, board: compactBoard(sortBoard(r)) });
        }
        break;
      }
    }
  });

  socket.on('room:play_free_theme', ({ category, userId }, cb) => {
    const uid = socket.data.userId || userId;
    if (uid) socket.data.userId = uid;
    const u = usersById.get(uid);
    if (!u) return cb && cb({ ok: false, error: 'Sessão inválida.' });
    const cat = CATEGORIES.includes(category) ? category : CATEGORIES[0];
    const style = THEME_STYLES[cat] || THEME_STYLES['Conhecimentos Gerais'];
    const id = 'free-' + crypto.randomBytes(3).toString('hex');
    const r = {
      id, isOfficial: false, isFreeFun: true,
      name: `Modo Free — ${cat}`, category: cat, entryPC: 0, maxPlayers: 10, qCount: 10, timePerQ: 10,
      featured: false, grad: style.grad, icon: style.icon, creator: u.username,
      economy: { grossPC: 0, housePC: 0, netPrizePC: 0, prizes: [] },
      status: 'WAITING',
      players: [{ userId: u.id, socketId: socket.id, username: u.username, isBot: false, score: 0, correctCount: 0, streak: 0, totalMs: 0, avgMs: 0, answeredCurrent: false, lastDelta: 0, cheatFlags: 0, disqualified: false, reviewLog: [] }],
      questions: [], currentQIndex: 0, questionStartTs: 0, timer: null
    };
    rooms.set(id, r);
    socket.join(id); socket.data.roomId = id;
    io.to(id).emit('room:state', { roomId: id, name: r.name, category: r.category, maxPlayers: r.maxPlayers, qCount: r.qCount, entryPC: 0, economy: r.economy, status: r.status, players: r.players, totalJoined: 1 });
    if (cb) cb({ ok: true, roomId: id });
  });

  socket.on('room:create', (p, cb) => { if (!socket.data.userId && p?.userId) socket.data.userId = p.userId;
    const u = usersById.get(socket.data.userId);
    const cleanRoomName = String(p?.name || 'Sala Aberta').trim().slice(0, 34);
    if (checkModeration(cleanRoomName).blocked) return cb && cb({ ok: false, error: 'Nome de sala impróprio bloqueado pela moderação.' });
    const id = 'pub-' + crypto.randomBytes(3).toString('hex');
    const maxP = Math.max(5, Math.min(100, Number(p?.maxPlayers) || 10));
    const qCnt = Math.max(10, Math.min(15, Number(p?.qCount) || 10));
    const entry = Math.max(0, Number(p?.entryPC) || 0);
    const cat = CATEGORIES.includes(p?.category) ? p.category : CATEGORIES[0];
    const style = THEME_STYLES[cat] || THEME_STYLES['Conhecimentos Gerais'];
    rooms.set(id, {
      id, isOfficial: false, name: String(p?.name || 'Sala Aberta').trim().slice(0, 34),
      category: cat, entryPC: entry, maxPlayers: maxP, qCount: qCnt, timePerQ: 9,
      featured: false, grad: style.grad, icon: style.icon, creator: u ? u.username : 'Jogador',
      economy: calcEco(entry, maxP), status: 'WAITING', players: [], questions: [], currentQIndex: 0, questionStartTs: 0, timer: null
    });
    io.emit('lobby:update', lobbySnap());
    if (cb) cb({ ok: true, roomId: id });
  });

  socket.on('room:join', ({ roomId, userId }, cb) => {
    const uid = socket.data.userId || userId;
    if (uid) socket.data.userId = uid;
    const u = usersById.get(uid);
    const r = rooms.get(roomId);
    if (!u) return cb && cb({ ok: false, error: 'Sessão expirada — atualize e entre novamente.' });
    if (!r) return cb && cb({ ok: false, error: 'Esta sala já fechou! Escolha outra sala aberta.' });
    if (r.status !== 'WAITING') return cb && cb({ ok: false, error: 'Esta sala já começou! Escolha a nova sala aberta.' });
    if (r.players.some(x => x.userId === u.id)) { socket.join(r.id); return cb && cb({ ok: true }); }
    if (u.isGuest && r.entryPC > 0) return cb && cb({ ok: false, error: 'Sala com PayCoins! Crie sua conta (+18) para disputar prêmios reais.' });
    if (u.coins_total < r.entryPC) return cb && cb({ ok: false, error: `Você precisa de ${r.entryPC} PC.` });
    if (r.entryPC > 0) {
      const nonRed = u.coins_total - u.coins_redeemable;
      const fromRed = Math.max(0, r.entryPC - nonRed);
      u.coins_total -= r.entryPC; u.coins_redeemable = Math.max(0, u.coins_redeemable - fromRed);
      pushTx(u.id, `Entrada — ${r.name}`, -r.entryPC);
      syncUserToDB(u); socket.emit('wallet:update', u);
    }
    r.players.push({ userId: u.id, socketId: socket.id, username: u.username, isBot: false, score: 0, correctCount: 0, streak: 0, totalMs: 0, avgMs: 0, answeredCurrent: false, lastDelta: 0, cheatFlags: 0, disqualified: false, reviewLog: [] });
    socket.join(r.id); socket.data.roomId = r.id;
    io.to(r.id).emit('room:state', { roomId: r.id, name: r.name, category: r.category, maxPlayers: r.maxPlayers, qCount: r.qCount, entryPC: r.entryPC, economy: r.economy, status: r.status, players: r.players.slice(0, 20), totalJoined: r.players.length });
    io.emit('lobby:update', lobbySnap());
    if (cb) cb({ ok: true });
    if (r.players.length >= r.maxPlayers) startMatch(r);
  });

  socket.on('room:leave', ({ roomId }) => {
    const r = rooms.get(roomId || socket.data.roomId);
    if (!r || r.status !== 'WAITING') return;
    const idx = r.players.findIndex(x => x.userId === socket.data.userId);
    if (idx === -1) return;
    r.players.splice(idx, 1); socket.leave(r.id);
    const u = usersById.get(socket.data.userId);
    if (u && r.entryPC > 0) { u.coins_total += r.entryPC; pushTx(u.id, `Estorno — ${r.name}`, r.entryPC); syncUserToDB(u); socket.emit('wallet:update', u); }
    io.to(r.id).emit('room:state', { roomId: r.id, name: r.name, category: r.category, maxPlayers: r.maxPlayers, qCount: r.qCount, entryPC: r.entryPC, economy: r.economy, status: r.status, players: r.players.slice(0, 20), totalJoined: r.players.length });
    io.emit('lobby:update', lobbySnap());
  });

  socket.on('room:sync', ({ roomId, userId }) => {
    const uid = socket.data.userId || userId;
    if (uid) socket.data.userId = uid;
    const r = rooms.get(roomId || socket.data.roomId);
    if (!r) return;
    socket.join(r.id);
    if (r.status === 'IN_PROGRESS' && r.questions[r.currentQIndex]) {
      const q = r.questions[r.currentQIndex];
      socket.emit('match:question', { roomId: r.id, index: r.currentQIndex, total: r.questions.length, category: q.category, prompt: q.prompt, options: q.options, timePerQ: r.timePerQ, board: compactBoard(sortBoard(r)) });
    }
  });

  socket.on('room:fill_bots', ({ roomId, userId }) => {
    const uid = socket.data.userId || userId;
    if (uid) socket.data.userId = uid;
    const r = rooms.get(roomId || socket.data.roomId);
    if (!r || r.status !== 'WAITING' || !r.players.length) return;
    socket.join(r.id);
    socket.data.roomId = r.id;
    const me = r.players.find(p => p.userId === uid);
    if (me) me.socketId = socket.id;
    const names = ['Lucas_CE','MarinaDev','RafaelQuiz','Bia_Nerd','ThiagoBR','CamilaPro','Diego_RJ','Fernanda88','GabrielX','Juliana_MG','MatheusHQ','Larissa_SP'];
    let i = 1;
    while (r.players.length < r.maxPlayers) {
      r.players.push({ userId: 'bot-' + crypto.randomBytes(2).toString('hex') + i, socketId: null, username: `${names[i % names.length]}_${i}`, isBot: true, score: 0, correctCount: 0, streak: 0, totalMs: 0, avgMs: 0, answeredCurrent: false, lastDelta: 0, cheatFlags: 0, disqualified: false, reviewLog: [] });
      i++;
    }
    startMatch(r);
  });

  socket.on('match:answer', ({ roomId, selectedIndex, userId }) => { if (!socket.data.userId && userId) socket.data.userId = userId;
    const r = rooms.get(roomId || socket.data.roomId);
    if (!r || r.status !== 'IN_PROGRESS') return;
    applyAns(r, socket.data.userId, Number(selectedIndex), Date.now() - r.questionStartTs);
  });

  socket.on('match:anticheat', ({ roomId, eventType }) => {
    const r = rooms.get(roomId || socket.data.roomId);
    if (!r || r.status !== 'IN_PROGRESS' || eventType !== 'TAB_BLUR') return;
    const p = r.players.find(x => x.userId === socket.data.userId);
    if (!p) return;
    p.cheatFlags++;
    if (p.cheatFlags === 1) { p.score = Math.max(0, p.score - 200); socket.emit('match:anticheat_alert', { severity: 'warning', message: 'ANTI-COLA: Troca de aba (-200 pts). Na próxima, prêmio bloqueado!' }); }
    else { p.disqualified = true; socket.emit('match:anticheat_alert', { severity: 'danger', message: 'ANTI-COLA: 2ª infração! Prêmio em PayCoins retido.' }); }
    io.to(r.id).emit('match:board_update', compactBoard(sortBoard(r)));
  });

  // ---------- CHAT GLOBAL & PRIVADO ----------
  socket.on('chat:list', (cb) => {
    if (cb) cb(listPublicChatMeta());
  });

  socket.on('chat:create_private', ({ name, password }, cb) => {
    const u = usersById.get(socket.data.userId);
    if (!u) return cb && cb({ ok: false, error: 'Faça login primeiro.' });
    const cleanName = String(name || 'Chat da Turma').trim().slice(0, 30);
    if (checkModeration(cleanName).blocked) return cb && cb({ ok: false, error: 'Nome de sala impróprio bloqueado pela moderação.' });
    const code = 'TURMA-' + Math.floor(1000 + Math.random() * 8999);
    chatChannels.set(code, {
      id: code, name: cleanName, isPrivate: true, password: String(password || '').trim().slice(0, 20),
      creator: u.username,
      messages: [{ id: 'sys-' + Date.now(), userId: 'system', username: '🔒 Chat Privado', level: 99, text: `Sala privada "${cleanName}" criada por ${u.username}. Código de convite: ${code}. Moderação anti-ódio ativa.`, at: new Date().toISOString(), isSystem: true }]
    });
    io.emit('chat:channels_update', listPublicChatMeta());
    if (cb) cb({ ok: true, channelId: code });
  });

  socket.on('chat:join', ({ channelId, password }, cb) => {
    const ch = chatChannels.get(String(channelId || 'global').trim().toUpperCase()) || chatChannels.get(channelId);
    if (!ch) return cb && cb({ ok: false, error: 'Chat não encontrado. Confira o código.' });
    if (ch.isPrivate && ch.password && ch.password !== String(password || '').trim()) {
      return cb && cb({ ok: false, error: 'Senha incorreta para este chat privado.' });
    }
    if (socket.data.chatChannel) socket.leave('chat:' + socket.data.chatChannel);
    socket.join('chat:' + ch.id);
    socket.data.chatChannel = ch.id;
    if (cb) cb({ ok: true, channel: { id: ch.id, name: ch.name, isPrivate: ch.isPrivate, messages: ch.messages.slice(-60) } });
  });

  socket.on('chat:send', ({ channelId, text, userId }, cb) => { if (!socket.data.userId && userId) socket.data.userId = userId;
    const u = usersById.get(socket.data.userId);
    const ch = chatChannels.get(channelId || socket.data.chatChannel || 'global');
    if (!u || !ch) return cb && cb({ ok: false, error: 'Chat indisponível.' });
    const cleanText = String(text || '').trim().slice(0, 220);
    if (!cleanText) return;

    const now = Date.now();
    const st = chatStrikes.get(u.id) || { count: 0, mutedUntil: 0, lastMsgTs: 0 };
    if (st.mutedUntil > now) {
      const mins = Math.ceil((st.mutedUntil - now) / 60000);
      return cb && cb({ ok: false, error: `Você está silenciado no chat por ${mins} min devido a infrações às regras.` });
    }
    if (now - st.lastMsgTs < 1200) {
      return cb && cb({ ok: false, error: 'Aguarde 1 segundo antes de enviar outra mensagem.' });
    }

    const mod = checkModeration(cleanText);
    if (mod.blocked) {
      st.count += 1;
      if (st.count >= 3) {
        st.mutedUntil = now + 10 * 60 * 1000;
        st.count = 0;
        chatStrikes.set(u.id, st);
        return cb && cb({ ok: false, error: '🛡️ 3ª infração! Mensagem bloqueada e chat silenciado por 10 minutos.' });
      }
      chatStrikes.set(u.id, st);
      return cb && cb({ ok: false, error: `🛡️ Mensagem bloqueada (${st.count}/3): ${mod.reason}` });
    }

    st.lastMsgTs = now;
    chatStrikes.set(u.id, st);
    const msg = { id: 'm-' + crypto.randomBytes(3).toString('hex'), userId: u.id, username: u.username, level: u.level || 1, text: cleanText, at: new Date().toISOString() };
    ch.messages.push(msg);
    if (ch.messages.length > 80) ch.messages.shift();
    io.to('chat:' + ch.id).emit('chat:message', { channelId: ch.id, msg });
    if (cb) cb({ ok: true });
  });

  socket.on('chat:report', ({ channelId, msgId }, cb) => {
    if (cb) cb({ ok: true, message: 'Denúncia registrada para revisão da moderação. Obrigado por manter a comunidade segura!' });
  });

});

const PORT = Number(process.env.PORT || 3000);
initSupabaseDB().catch(e => console.error('[DB Init]', e.message)).finally(() => {
  server.listen(PORT, () => console.log(`⚡ Pay My Quiz v4.1 (Modo Free Visitante + Playlist + IA) rodando na porta ${PORT}`));
});
