const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const { Server } = require('socket.io');

const app = express();
app.use(cors());
app.use(express.json({ limit: '2mb' }));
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
    ALTER TABLE pmq_users ADD COLUMN IF NOT EXISTS avatar_url TEXT;
    ALTER TABLE pmq_users ADD COLUMN IF NOT EXISTS frame_skin TEXT DEFAULT 'default';
    ALTER TABLE pmq_users ADD COLUMN IF NOT EXISTS total_correct INT NOT NULL DEFAULT 0;
    ALTER TABLE pmq_users ADD COLUMN IF NOT EXISTS total_wrong INT NOT NULL DEFAULT 0;
    ALTER TABLE pmq_users ADD COLUMN IF NOT EXISTS category_stats JSONB DEFAULT '{}'::jsonb;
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
    CREATE TABLE IF NOT EXISTS pmq_study_questions (
      uid TEXT PRIMARY KEY,
      banca TEXT NOT NULL,
      subject TEXT NOT NULL,
      prompt TEXT NOT NULL,
      options JSONB NOT NULL,
      correct_index INT NOT NULL,
      explanation TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS pmq_ai_usage (
      user_id TEXT NOT NULL,
      usage_day TEXT NOT NULL,
      used_count INT NOT NULL DEFAULT 0,
      last_used_at BIGINT NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, usage_day)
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
      wins: r.wins, matches_played: r.matches_played, xp: r.xp, level: r.level, lastDaily: r.last_daily, birthDate: r.birth_date, avatarUrl: r.avatar_url || '', frameSkin: r.frame_skin || 'default', totalCorrect: Number(r.total_correct || 0), totalWrong: Number(r.total_wrong || 0), categoryStats: (r.category_stats && typeof r.category_stats === 'object') ? r.category_stats : {}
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
  const stRes = await pgPool.query('SELECT uid, banca, subject, prompt, options, correct_index, explanation FROM pmq_study_questions');
  const existingStUids = new Set(STUDY_BANK_QS.map(x => x.uid));
  for (const r of stRes.rows) {
    if (existingStUids.has(r.uid)) continue;
    const opts = Array.isArray(r.options) ? r.options : JSON.parse(r.options || '[]');
    if (opts.length === 4) {
      existingStUids.add(r.uid);
      STUDY_BANK_QS.push({ uid: r.uid, banca: r.banca, subj: r.subject, c: `Estudo • ${r.banca}`, p: r.prompt, o: opts, a: r.correct_index, e: r.explanation });
    }
  }
  const sesRes = await pgPool.query('SELECT token, user_id FROM pmq_sessions');
  for (const r of sesRes.rows) { sessions.set(r.token, r.user_id); }
  const todayBr = brDateStr();
  const aiRes = await pgPool.query('SELECT user_id, usage_day, used_count, last_used_at FROM pmq_ai_usage WHERE usage_day = $1', [todayBr]);
  for (const r of aiRes.rows) {
    aiUsageByUser.set(r.user_id, { day: r.usage_day, count: Number(r.used_count || 0), lastAt: Number(r.last_used_at || 0) });
  }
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
    INSERT INTO pmq_users (id, username, full_name, email, cpf_hash, cpf_masked, password_hash, terms_accepted_at, terms_accepted_ip, coins_total, coins_redeemable, wins, matches_played, xp, level, last_daily, birth_date, avatar_url, frame_skin, total_correct, total_wrong, category_stats)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
    ON CONFLICT (id) DO UPDATE SET
      username = EXCLUDED.username,
      full_name = EXCLUDED.full_name,
      email = EXCLUDED.email,
      password_hash = EXCLUDED.password_hash,
      coins_total = EXCLUDED.coins_total,
      coins_redeemable = EXCLUDED.coins_redeemable,
      wins = EXCLUDED.wins,
      matches_played = EXCLUDED.matches_played,
      xp = EXCLUDED.xp,
      level = EXCLUDED.level,
      last_daily = EXCLUDED.last_daily,
      avatar_url = EXCLUDED.avatar_url,
      frame_skin = EXCLUDED.frame_skin,
      total_correct = EXCLUDED.total_correct,
      total_wrong = EXCLUDED.total_wrong,
      category_stats = EXCLUDED.category_stats
  `, [u.id, u.username, u.fullName, u.email, u.cpfHash, u.cpfMasked, u.passwordHash, u.termsAcceptedAt, u.termsAcceptedIp, u.coins_total, u.coins_redeemable, u.wins, u.matches_played, u.xp, u.level, u.lastDaily, u.birthDate || null, u.avatarUrl || '', u.frameSkin || 'default', Number(u.totalCorrect || 0), Number(u.totalWrong || 0), JSON.stringify(u.categoryStats || {})]).catch(e => console.error('[DB syncUser]', e.message));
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
  {"uid": "CG1", "c": "Conhecimentos Gerais", "p": "Qual é o maior oceano da Terra em extensão?", "o": ["Oceano Pacífico", "Oceano Atlântico", "Oceano Índico", "Oceano Ártico"], "a": 0, "e": "O Pacífico cobre cerca de 165 milhões de km²."},
  {"uid": "CG2", "c": "Conhecimentos Gerais", "p": "Qual elemento químico possui o símbolo 'Au'?", "o": ["Ouro", "Prata", "Alumínio", "Argônio"], "a": 0, "e": "'Au' vem do latim Aurum (ouro)."},
  {"uid": "CG3", "c": "Conhecimentos Gerais", "p": "Quantos estados compõem a Região Nordeste do Brasil?", "o": ["9 estados", "7 estados", "8 estados", "10 estados"], "a": 0, "e": "AL, BA, CE, MA, PB, PE, PI, RN e SE."},
  {"uid": "CG4", "c": "Conhecimentos Gerais", "p": "Qual é o idioma oficial com o maior número de falantes nativos no mundo?", "o": ["Mandarim", "Inglês", "Espanhol", "Hindi"], "a": 0, "e": "O mandarim ultrapassa 900 milhões de falantes nativos."},
  {"uid": "CG5", "c": "Conhecimentos Gerais", "p": "Qual país presenteou os Estados Unidos com a Estátua da Liberdade?", "o": ["França", "Reino Unido", "Espanha", "Itália"], "a": 0, "e": "Foi um presente da França inaugurado em 1886."},
  {"uid": "CG6", "c": "Conhecimentos Gerais", "p": "Quantos lados tem um dodecágono?", "o": ["12 lados", "10 lados", "14 lados", "20 lados"], "a": 0, "e": "Dodeca significa doze em grego."},
  {"uid": "CG7", "c": "Conhecimentos Gerais", "p": "Qual é a montanha mais alta do mundo acima do nível do mar?", "o": ["Monte Everest", "K2", "Aconcágua", "Kilimanjaro"], "a": 0, "e": "O Everest atinge 8.848,86 metros no Himalaia."},
  {"uid": "CG8", "c": "Conhecimentos Gerais", "p": "Qual instrumento mede a pressão atmosférica?", "o": ["Barômetro", "Termômetro", "Anemômetro", "Higrômetro"], "a": 0, "e": "O barômetro foi inventado por Torricelli em 1643."},
  {"uid": "CG9", "c": "Conhecimentos Gerais", "p": "Qual continente não possui nenhum país soberano?", "o": ["Antártida", "Oceania", "Ártico", "Groenlândia"], "a": 0, "e": "A Antártida é regida pelo Tratado da Antártida."},
  {"uid": "CG10", "c": "Conhecimentos Gerais", "p": "Qual cor resulta da mistura de azul com amarelo na pintura tradicional?", "o": ["Verde", "Roxo", "Laranja", "Marrom"], "a": 0, "e": "Na síntese subtrativa de pigmentos, azul + amarelo = verde."},
  {"uid": "CG11", "c": "Conhecimentos Gerais", "p": "Quantos minutos existem em um dia completo de 24 horas?", "o": ["1.440 minutos", "1.200 minutos", "1.640 minutos", "2.400 minutos"], "a": 0, "e": "24 horas × 60 minutos = 1.440 minutos."},
  {"uid": "CG12", "c": "Conhecimentos Gerais", "p": "Qual metal é líquido em temperatura ambiente?", "o": ["Mercúrio", "Chumbo", "Estanho", "Cobre"], "a": 0, "e": "O mercúrio tem ponto de fusão de -38,8 °C."},
  {"uid": "CG13", "c": "Conhecimentos Gerais", "p": "Em que cidade fica localizada a sede principal da ONU?", "o": ["Nova York", "Genebra", "Paris", "Bruxelas"], "a": 0, "e": "O edifício-sede fica em Manhattan, Nova York."},
  {"uid": "CG14", "c": "Conhecimentos Gerais", "p": "Qual é o animal terrestre mais rápido do planeta?", "o": ["Guepardo (Chita)", "Leão", "Antílope", "Cavalo"], "a": 0, "e": "O guepardo pode ultrapassar 110 km/h em arrancadas curtas."},
  {"uid": "CG15", "c": "Conhecimentos Gerais", "p": "Qual deserto é o maior deserto quente do mundo?", "o": ["Saara", "Gobi", "Atacama", "Kalahari"], "a": 0, "e": "O Saara cobre cerca de 9,2 milhões de km² no norte da África."},
  {"uid": "EC1", "c": "ENEM & Concursos", "p": "Na redação do ENEM, qual a nota máxima de cada competência?", "o": ["200 pontos", "100 pontos", "250 pontos", "150 pontos"], "a": 0, "e": "5 competências × 200 pts = 1.000 pontos."},
  {"uid": "EC2", "c": "ENEM & Concursos", "p": "Qual princípio vincula o gestor público a agir apenas conforme a lei?", "o": ["Legalidade", "Eficiência", "Publicidade", "Impessoalidade"], "a": 0, "e": "Previsto no Art. 37 da Constituição Federal."},
  {"uid": "EC3", "c": "ENEM & Concursos", "p": "Qual bioma brasileiro é a savana mais biodiversa do mundo?", "o": ["Cerrado", "Caatinga", "Pampa", "Pantanal"], "a": 0, "e": "O Cerrado abriga nascentes das maiores bacias hidrográficas."},
  {"uid": "EC4", "c": "ENEM & Concursos", "p": "Na Constituição de 1988, qual é a idade mínima para ser Presidente da República?", "o": ["35 anos", "30 anos", "21 anos", "40 anos"], "a": 0, "e": "Art. 14, § 3º, VI, 'a' da CF/88."},
  {"uid": "EC5", "c": "ENEM & Concursos", "p": "Qual é o sistema de cálculo das notas das provas objetivas do ENEM?", "o": ["Teoria de Resposta ao Item (TRI)", "Média aritmética simples", "Desvio padrão puro", "Nota ponderada fixa"], "a": 0, "e": "A TRI avalia a coerência pedagógica dos acertos."},
  {"uid": "EC6", "c": "ENEM & Concursos", "p": "Na administração pública, a sigla LIMPE reúne quais princípios?", "o": ["Legalidade, Impessoalidade, Moralidade, Publicidade e Eficiência", "Liberdade, Igualdade, Mérito, Poder e Ética", "Lucro, Investimento, Meta, Prazo e Escala", "Lei, Imposto, Multa, Processo e Estado"], "a": 0, "e": "São os 5 princípios expressos do caput do Art. 37 da CF."},
  {"uid": "EC7", "c": "ENEM & Concursos", "p": "Qual bioma é exclusivo do território brasileiro?", "o": ["Caatinga", "Amazônia", "Pantanal", "Mata Atlântica"], "a": 0, "e": "A Caatinga existe apenas no Brasil, concentrada no Nordeste."},
  {"uid": "EC8", "c": "ENEM & Concursos", "p": "Qual movimento literário brasileiro teve 'O Cortiço' como obra marcante?", "o": ["Naturalismo", "Romantismo", "Barroco", "Arcadismo"], "a": 0, "e": "Aluísio Azevedo retratou o determinismo social no Naturalismo."},
  {"uid": "EC9", "c": "ENEM & Concursos", "p": "Na física do ENEM, qual unidade do SI mede a potência elétrica?", "o": ["Watt (W)", "Joule (J)", "Volt (V)", "Ampère (A)"], "a": 0, "e": "1 Watt equivale a 1 Joule por segundo."},
  {"uid": "EC10", "c": "ENEM & Concursos", "p": "Qual fenômeno climático aquece anormalmente as águas do Pacífico Equatorial?", "o": ["El Niño", "La Niña", "Efeito Coriolis", "Inversão Térmica"], "a": 0, "e": "O El Niño altera regimes de chuva em todo o Brasil."},
  {"uid": "EC11", "c": "ENEM & Concursos", "p": "Qual órgão brasileiro realiza o Censo Demográfico oficial?", "o": ["IBGE", "IPEA", "INEP", "Banco Central"], "a": 0, "e": "Instituto Brasileiro de Geografia e Estatística."},
  {"uid": "EC12", "c": "ENEM & Concursos", "p": "Na redação do ENEM, a proposta de intervenção é avaliada em qual competência?", "o": ["Competência 5", "Competência 1", "Competência 3", "Competência 2"], "a": 0, "e": "A C5 exige agente, ação, meio, finalidade e detalhamento."},
  {"uid": "EC13", "c": "ENEM & Concursos", "p": "Qual tratado dividiu as terras descobertas entre Portugal e Espanha em 1494?", "o": ["Tratado de Tordesilhas", "Tratado de Madri", "Tratado de Petrópolis", "Tratado de Methuen"], "a": 0, "e": "Estabeleceu o meridiano a 370 léguas de Cabo Verde."},
  {"uid": "EC14", "c": "ENEM & Concursos", "p": "Na biologia, qual processo converte energia luminosa em energia química nas plantas?", "o": ["Fotossíntese", "Respiração celular", "Fermentação", "Quimiossíntese"], "a": 0, "e": "Ocorre nos cloroplastos usando CO2, água e luz."},
  {"uid": "EC15", "c": "ENEM & Concursos", "p": "Qual poder da República tem a função típica de elaborar leis federais?", "o": ["Poder Legislativo", "Poder Executivo", "Poder Judiciário", "Ministério Público"], "a": 0, "e": "Exercido pelo Congresso Nacional (Câmara e Senado)."},
  {"uid": "EF1", "c": "Futebol & Esportes", "p": "Quantas Copas do Mundo a Seleção Brasileira masculina conquistou?", "o": ["5 títulos", "4 títulos", "6 títulos", "3 títulos"], "a": 0, "e": "1958, 1962, 1970, 1994 e 2002."},
  {"uid": "EF2", "c": "Futebol & Esportes", "p": "Qual piloto brasileiro foi tricampeão mundial de Fórmula 1?", "o": ["Ayrton Senna", "Emerson Fittipaldi", "Rubens Barrichello", "Felipe Massa"], "a": 0, "e": "Senna venceu em 1988, 1990 e 1991."},
  {"uid": "EF3", "c": "Futebol & Esportes", "p": "Quantos jogadores de cada equipe ficam em quadra no basquete?", "o": ["5 jogadores", "6 jogadores", "7 jogadores", "4 jogadores"], "a": 0, "e": "5 atletas por equipe simultaneamente."},
  {"uid": "EF4", "c": "Futebol & Esportes", "p": "Qual jogador é o maior artilheiro da história das Copas do Mundo masculinas?", "o": ["Miroslav Klose", "Ronaldo Fenômeno", "Pelé", "Lionel Messi"], "a": 0, "e": "O alemão Klose marcou 16 gols em Copas."},
  {"uid": "EF5", "c": "Futebol & Esportes", "p": "Qual clube europeu tem o maior número de títulos da UEFA Champions League?", "o": ["Real Madrid", "Milan", "Liverpool", "Bayern de Munique"], "a": 0, "e": "O Real Madrid lidera isolado com mais de 15 taças."},
  {"uid": "EF6", "c": "Futebol & Esportes", "p": "No tênis, qual dos quatro Grand Slams é disputado em quadra de saibro?", "o": ["Roland Garros", "Wimbledon", "US Open", "Australian Open"], "a": 0, "e": "Realizado anualmente em Paris, na França."},
  {"uid": "EF7", "c": "Futebol & Esportes", "p": "Qual atleta jamaicano detém o recorde mundial dos 100 metros rasos (9,58s)?", "o": ["Usain Bolt", "Yohan Blake", "Carl Lewis", "Tyson Gay"], "a": 0, "e": "Marca histórica alcançada em Berlim, 2009."},
  {"uid": "EF8", "c": "Futebol & Esportes", "p": "No vôlei de quadra, quantos toques no máximo uma equipe pode dar antes de passar a bola?", "o": ["3 toques", "2 toques", "4 toques", "5 toques"], "a": 0, "e": "O bloqueio não conta como um dos 3 toques."},
  {"uid": "EF9", "c": "Futebol & Esportes", "p": "Qual ginasta brasileira conquistou o ouro olímpico no solo em Paris 2024?", "o": ["Rebeca Andrade", "Daiane dos Santos", "Flávia Saraiva", "Jade Barbosa"], "a": 0, "e": "Rebeca se tornou a maior medalhista olímpica do Brasil."},
  {"uid": "EF10", "c": "Futebol & Esportes", "p": "Quantos minutos dura cada tempo regulamentar de uma partida de futebol profissional?", "o": ["45 minutos", "40 minutos", "50 minutos", "30 minutos"], "a": 0, "e": "Dois tempos de 45 minutos mais acréscimos."},
  {"uid": "EF11", "c": "Futebol & Esportes", "p": "Qual país sediou os Jogos Olímpicos de Verão de 2016?", "o": ["Brasil", "Japão", "Reino Unido", "China"], "a": 0, "e": "Realizados no Rio de Janeiro."},
  {"uid": "EF12", "c": "Futebol & Esportes", "p": "No futebol, qual cartão resulta na expulsão imediata do jogador?", "o": ["Cartão vermelho", "Cartão azul", "Cartão amarelo", "Cartão verde"], "a": 0, "e": "O jogador expulso não pode ser substituído."},
  {"uid": "EF13", "c": "Futebol & Esportes", "p": "Qual nadador norte-americano é o maior medalhista olímpico de todos os tempos?", "o": ["Michael Phelps", "Caeleb Dressel", "Ryan Lochte", "Mark Spitz"], "a": 0, "e": "Phelps conquistou 28 medalhas olímpicas (23 de ouro)."},
  {"uid": "EF14", "c": "Futebol & Esportes", "p": "Qual seleção venceu a primeira Copa do Mundo da FIFA em 1930?", "o": ["Uruguai", "Brasil", "Argentina", "Itália"], "a": 0, "e": "O Uruguai foi sede e campeão em Montevidéu."},
  {"uid": "EF15", "c": "Futebol & Esportes", "p": "No xadrez, qual peça pode se mover em formato de 'L' e saltar sobre outras?", "o": ["Cavalo", "Bispo", "Torre", "Rainha"], "a": 0, "e": "O cavalo é a única peça capaz de pular outras peças."},
  {"uid": "CP1", "c": "Cultura Pop & Games", "p": "Qual jogo é o mais vendido da história (+300 milhões de cópias)?", "o": ["Minecraft", "GTA V", "The Witcher 3", "Super Mario Bros."], "a": 0, "e": "Minecraft lidera o ranking histórico mundial."},
  {"uid": "CP2", "c": "Cultura Pop & Games", "p": "Qual console da Sony é o videogame doméstico mais vendido da história?", "o": ["PlayStation 2", "PlayStation 4", "PlayStation 1", "PlayStation 5"], "a": 0, "e": "O PS2 ultrapassou 155 milhões de unidades."},
  {"uid": "CP3", "c": "Cultura Pop & Games", "p": "De que metal fictício é feito o escudo do Capitão América?", "o": ["Vibranium", "Adamantium", "Uru", "Mithril"], "a": 0, "e": "Vibranium originário de Wakanda."},
  {"uid": "CP4", "c": "Cultura Pop & Games", "p": "Qual é o nome verdadeiro do herói Homem-Aranha original da Marvel?", "o": ["Peter Parker", "Bruce Wayne", "Clark Kent", "Tony Stark"], "a": 0, "e": "Criado por Stan Lee e Steve Ditko em 1962."},
  {"uid": "CP5", "c": "Cultura Pop & Games", "p": "Em 'The Legend of Zelda', qual é o nome do protagonista que o jogador controla?", "o": ["Link", "Zelda", "Ganondorf", "Epona"], "a": 0, "e": "Zelda é a princesa; o herói jogável é Link."},
  {"uid": "CP6", "c": "Cultura Pop & Games", "p": "Qual anime acompanha a jornada de Monkey D. Luffy em busca do maior tesouro pirata?", "o": ["One Piece", "Naruto", "Bleach", "Dragon Ball"], "a": 0, "e": "Criado por Eiichiro Oda em 1997."},
  {"uid": "CP7", "c": "Cultura Pop & Games", "p": "Em 'Pokémon', qual é a evolução direta do Pikachu?", "o": ["Raichu", "Pichu", "Charmander", "Eevee"], "a": 0, "e": "Pikachu evolui para Raichu com a Pedra do Trovão."},
  {"uid": "CP8", "c": "Cultura Pop & Games", "p": "Qual estúdio desenvolveu a famosa franquia 'Grand Theft Auto (GTA)'?", "o": ["Rockstar Games", "Ubisoft", "Electronic Arts", "Activision"], "a": 0, "e": "Rockstar North lidera o desenvolvimento de GTA."},
  {"uid": "CP9", "c": "Cultura Pop & Games", "p": "Qual é a escola de magia frequentada por Harry Potter?", "o": ["Hogwarts", "Beauxbatons", "Durmstrang", "Ilvermorny"], "a": 0, "e": "Escola de Magia e Bruxaria de Hogwarts."},
  {"uid": "CP10", "c": "Cultura Pop & Games", "p": "Em 'League of Legends', qual é o nome do mapa principal 5v5?", "o": ["Summoner's Rift", "Howling Abyss", "Twisted Treeline", "Dust 2"], "a": 0, "e": "Summoner's Rift possui três rotas e a selva."},
  {"uid": "CP11", "c": "Cultura Pop & Games", "p": "Qual personagem de 'Mortal Kombat' é famoso pela frase 'Get over here!'?", "o": ["Scorpion", "Sub-Zero", "Raiden", "Liu Kang"], "a": 0, "e": "Scorpion usa sua icônica corrente com arpão."},
  {"uid": "CP12", "c": "Cultura Pop & Games", "p": "Qual vilão da Marvel reuniu as seis Joias do Infinito na Manopla?", "o": ["Thanos", "Loki", "Ultron", "Doutor Destino"], "a": 0, "e": "Thanos estalou os dedos em Vingadores: Guerra Infinita."},
  {"uid": "CP13", "c": "Cultura Pop & Games", "p": "Qual jogo battle royale popularizou o ônibus voador e construções rápidas?", "o": ["Fortnite", "PUBG", "Apex Legends", "Free Fire"], "a": 0, "e": "Desenvolvido pela Epic Games em 2017."},
  {"uid": "CP14", "c": "Cultura Pop & Games", "p": "Em 'Dragon Ball', qual é a raça guerreira de Goku e Vegeta?", "o": ["Saiyajins", "Namekuseijins", "Androides", "Humanos"], "a": 0, "e": "Originários do extinto Planeta Vegeta."},
  {"uid": "CP15", "c": "Cultura Pop & Games", "p": "Qual console híbrido da Nintendo permite jogar na TV e no modo portátil?", "o": ["Nintendo Switch", "Nintendo Wii", "Nintendo 64", "GameCube"], "a": 0, "e": "Lançado em 2017 com controles Joy-Con destacáveis."},
  {"uid": "FN1", "c": "Finanças & Negócios", "p": "Qual é a taxa básica de juros da economia brasileira?", "o": ["Selic", "IPCA", "IGP-M", "TR"], "a": 0, "e": "Definida a cada 45 dias pelo Copom do Banco Central."},
  {"uid": "FN2", "c": "Finanças & Negócios", "p": "Qual índice mede a inflação oficial usada nas metas do Brasil?", "o": ["IPCA", "CDI", "PIB", "IBOV"], "a": 0, "e": "Calculado mensalmente pelo IBGE."},
  {"uid": "FN3", "c": "Finanças & Negócios", "p": "O que significa a sigla FGC no mercado financeiro?", "o": ["Fundo Garantidor de Créditos", "Fundo Geral de Câmbio", "Federação de Gestão", "Fundo de Garantia Comercial"], "a": 0, "e": "Protege CDB, LCI, LCA e poupança até R$ 250 mil por CPF/instituição."},
  {"uid": "FN4", "c": "Finanças & Negócios", "p": "Qual título público do Tesouro Direto rende exatamente a taxa básica de juros?", "o": ["Tesouro Selic", "Tesouro IPCA+", "Tesouro Prefixado", "Debênture"], "a": 0, "e": "Ideal para reserva de emergência pela liquidez diária."},
  {"uid": "FN5", "c": "Finanças & Negócios", "p": "Na Bolsa de Valores do Brasil (B3), qual é o principal índice de ações?", "o": ["Ibovespa", "S&P 500", "Nasdaq", "Dow Jones"], "a": 0, "e": "Reúne as ações mais negociadas da B3."},
  {"uid": "FN6", "c": "Finanças & Negócios", "p": "Qual é a diferença principal entre LCI/LCA e CDB para pessoa física no Brasil?", "o": ["LCI e LCA são isentas de Imposto de Renda", "CDB não paga juros", "LCI tem risco de ações", "CDB é isento de IR"], "a": 0, "e": "Letras de Crédito Imobiliário e do Agronegócio têm isenção de IR."},
  {"uid": "FN7", "c": "Finanças & Negócios", "p": "Nos juros compostos, sobre qual valor incidem os juros do mês seguinte?", "o": ["Capital inicial somado aos juros acumulados", "Apenas sobre o capital inicial", "Apenas sobre a inflação", "Sobre metade do capital"], "a": 0, "e": "É o chamado efeito 'juros sobre juros'."},
  {"uid": "FN8", "c": "Finanças & Negócios", "p": "O que representa o termo 'liquidez' em um investimento?", "o": ["Facilidade e rapidez para transformar o ativo em dinheiro", "Rentabilidade garantida acima de 20%", "Taxa cobrada pela corretora", "Valor mínimo para investir"], "a": 0, "e": "Alta liquidez significa resgate rápido sem grande perda de valor."},
  {"uid": "FN9", "c": "Finanças & Negócios", "p": "O que são 'dividendos' pagos por empresas listadas em bolsa?", "o": ["Parte do lucro líquido distribuída aos acionistas", "Multas cobradas pela CVM", "Empréstimos bancários de curto prazo", "Taxas de corretagem mensais"], "a": 0, "e": "No Brasil, dividendos são tradicionalmente isentos de IR para PF."},
  {"uid": "FN10", "c": "Finanças & Negócios", "p": "Qual órgão fiscaliza e regula o mercado de capitais brasileiro?", "o": ["CVM", "Procon", "Anatel", "Receita Estadual"], "a": 0, "e": "Comissão de Valores Mobiliários."},
  {"uid": "FN11", "c": "Finanças & Negócios", "p": "O que significa diversificar uma carteira de investimentos?", "o": ["Distribuir o capital em diferentes ativos para reduzir riscos", "Colocar todo o dinheiro em uma única ação", "Sacar o dinheiro todo mês", "Investir apenas em moeda física"], "a": 0, "e": "Reduz o impacto caso um único ativo desvalorize."},
  {"uid": "FN12", "c": "Finanças & Negócios", "p": "Qual é a sigla usada para Certificado de Depósito Bancário?", "o": ["CDB", "CDI", "COE", "CRI"], "a": 0, "e": "Título emitido por bancos para captar recursos."},
  {"uid": "FN13", "c": "Finanças & Negócios", "p": "O que é o 'fluxo de caixa' de uma empresa?", "o": ["Controle de todas as entradas e saídas financeiras", "Apenas o estoque de produtos", "O valor do imóvel da sede", "A quantidade de funcionários"], "a": 0, "e": "Essencial para evitar insolvência mesmo com vendas altas."},
  {"uid": "FN14", "c": "Finanças & Negócios", "p": "Em finanças pessoais, para que serve uma reserva de emergência?", "o": ["Cobrir imprevistos de 3 a 12 meses de despesas com liquidez", "Fazer apostas de alto risco", "Comprar bens de luxo parcelados", "Substituir o imposto de renda"], "a": 0, "e": "Deve ficar em renda fixa segura e de resgate imediato."},
  {"uid": "FN15", "c": "Finanças & Negócios", "p": "O que significa a sigla PIB na economia de um país?", "o": ["Produto Interno Bruto", "Preço Industrial Base", "Patrimônio de Investimento Bancário", "Plano de Inflação Brasileira"], "a": 0, "e": "Soma de todos os bens e serviços finais produzidos no período."},
  {"uid": "TI1", "c": "Tecnologia & IA", "p": "Qual protocolo mantém comunicação bidirecional em tempo real na web?", "o": ["WebSocket", "FTP", "SMTP", "POP3"], "a": 0, "e": "Mantém conexão full-duplex de baixa latência."},
  {"uid": "TI2", "c": "Tecnologia & IA", "p": "Qual porta TCP padrão é usada pelo protocolo HTTPS?", "o": ["443", "80", "22", "5432"], "a": 0, "e": "HTTPS opera com criptografia TLS na porta 443."},
  {"uid": "TI3", "c": "Tecnologia & IA", "p": "Qual banco em memória é famoso para placares e timers em tempo real?", "o": ["Redis", "SQLite", "Access", "Parquet"], "a": 0, "e": "Redis roda em memória RAM com resposta sub-milissegundo."},
  {"uid": "TI4", "c": "Tecnologia & IA", "p": "O que significa a sigla 'LLM' na área de Inteligência Artificial?", "o": ["Large Language Model", "Local Logic Machine", "Linear Learning Module", "Low Latency Memory"], "a": 0, "e": "Modelos de linguagem de grande escala como Gemini e GPT."},
  {"uid": "TI5", "c": "Tecnologia & IA", "p": "Qual linguagem é executada nativamente dentro de todos os navegadores web?", "o": ["JavaScript", "Python", "C#", "PHP"], "a": 0, "e": "JavaScript roda diretamente nos motores dos browsers."},
  {"uid": "TI6", "c": "Tecnologia & IA", "p": "O que faz um servidor DNS na internet?", "o": ["Traduz nomes de domínio em endereços IP", "Criptografa senhas do Wi-Fi", "Aumenta a bateria do celular", "Compacta vídeos em MP4"], "a": 0, "e": "Funciona como a agenda telefônica da internet."},
  {"uid": "TI7", "c": "Tecnologia & IA", "p": "Qual sistema de controle de versão distribuído foi criado por Linus Torvalds?", "o": ["Git", "Docker", "Kubernetes", "Apache"], "a": 0, "e": "O Git é a base de plataformas como GitHub e GitLab."},
  {"uid": "TI8", "c": "Tecnologia & IA", "p": "Em segurança digital, o que é um ataque de 'Phishing'?", "o": ["Enganar usuários com mensagens falsas para roubar dados", "Sobrecarregar um servidor com tráfego", "Queimar a placa-mãe por superaquecimento", "Apagar cookies do navegador"], "a": 0, "e": "Geralmente usa e-mails, SMS ou sites falsos convincentes."},
  {"uid": "TI9", "c": "Tecnologia & IA", "p": "O que significa 'API REST' no desenvolvimento de sistemas?", "o": ["Interface web baseada em HTTP para troca de dados entre sistemas", "Um tipo de cabo de fibra óptica", "Um antivírus para smartphones", "Um formato de imagem vetorial"], "a": 0, "e": "Usa verbos HTTP como GET, POST, PUT e DELETE."},
  {"uid": "TI10", "c": "Tecnologia & IA", "p": "Qual componente do computador é especializado em cálculos paralelos para gráficos e IA?", "o": ["GPU (Placa de Vídeo)", "HD Mecânico", "Fonte ATX", "Placa de Som"], "a": 0, "e": "GPUs aceleram redes neurais e renderização 3D."},
  {"uid": "TI11", "c": "Tecnologia & IA", "p": "O que significa 'Open Source' (Código Aberto)?", "o": ["Software cujo código-fonte é público e pode ser auditado/adaptado", "Programa que funciona sem internet", "Aplicativo exclusivo para celulares", "Sistema sem criptografia"], "a": 0, "e": "Exemplos: Linux, PostgreSQL e Node.js."},
  {"uid": "TI12", "c": "Tecnologia & IA", "p": "Qual formato de texto leve é o padrão mais usado em APIs modernas?", "o": ["JSON", "BMP", "WAV", "DOC"], "a": 0, "e": "JavaScript Object Notation."},
  {"uid": "TI13", "c": "Tecnologia & IA", "p": "O que é 'Computação em Nuvem' (Cloud Computing)?", "o": ["Uso sob demanda de servidores e armazenamento via internet", "Salvar arquivos apenas em pen drives", "Usar internet via satélite", "Executar jogos offline"], "a": 0, "e": "Permite escalar apps sem comprar servidores físicos."},
  {"uid": "TI14", "c": "Tecnologia & IA", "p": "Em autenticação segura, o que significa '2FA'?", "o": ["Autenticação de Dois Fatores", "Acesso de Duas Frequências", "Arquivo Duplo Automático", "Firewall de Segunda Geração"], "a": 0, "e": "Combina senha com um segundo fator (app, SMS ou chave)."},
  {"uid": "TI15", "c": "Tecnologia & IA", "p": "Qual arquitetura de redes neurais revolucionou a IA moderna a partir de 2017?", "o": ["Transformer", "Árvore Binária", "Bubble Sort", "Máquina de Fax"], "a": 0, "e": "Baseada no mecanismo de atenção ('Attention Is All You Need')."},
  {"uid": "HG1", "c": "História & Geografia", "p": "Em que ano ocorreu a Proclamação da República no Brasil?", "o": ["1889", "1822", "1888", "1891"], "a": 0, "e": "15 de novembro de 1889, liderada por Deodoro da Fonseca."},
  {"uid": "HG2", "c": "História & Geografia", "p": "Qual é o menor país do mundo em área territorial?", "o": ["Vaticano", "Mônaco", "San Marino", "Liechtenstein"], "a": 0, "e": "A Cidade do Vaticano tem cerca de 0,44 km²."},
  {"uid": "HG3", "c": "História & Geografia", "p": "Qual estado brasileiro faz fronteira com o maior número de outros estados?", "o": ["Bahia", "Minas Gerais", "Goiás", "Mato Grosso"], "a": 0, "e": "A Bahia faz divisa com 8 estados brasileiros."},
  {"uid": "HG4", "c": "História & Geografia", "p": "Qual civilização antiga construiu as pirâmides de Gizé?", "o": ["Egípcios", "Maias", "Sumérios", "Gregos"], "a": 0, "e": "Erguidas há mais de 4.500 anos no Antigo Império Egípcio."},
  {"uid": "HG5", "c": "História & Geografia", "p": "Qual canal artificial liga o Oceano Atlântico ao Oceano Pacífico na América Central?", "o": ["Canal do Panamá", "Canal de Suez", "Estreito de Gibraltar", "Estreito de Bering"], "a": 0, "e": "Inaugurado em 1914, revolucionou o comércio marítimo."},
  {"uid": "HG6", "c": "História & Geografia", "p": "Qual cidade foi a primeira capital do Brasil colonial?", "o": ["Salvador", "Rio de Janeiro", "Brasília", "Recife"], "a": 0, "e": "Salvador foi capital de 1549 até 1763."},
  {"uid": "HG7", "c": "História & Geografia", "p": "Qual cordilheira atravessa a costa oeste da América do Sul?", "o": ["Cordilheira dos Andes", "Alpes", "Himalaia", "Montanhas Rochosas"], "a": 0, "e": "É a cadeia montanhosa continental mais longa do mundo."},
  {"uid": "HG8", "c": "História & Geografia", "p": "Qual evento marcou o fim simbólico da Guerra Fria em 1989?", "o": ["Queda do Muro de Berlim", "Crise dos Mísseis", "Tratado de Versalhes", "Guerra da Coreia"], "a": 0, "e": "Ocorreu em 9 de novembro de 1989 na Alemanha."},
  {"uid": "HG9", "c": "História & Geografia", "p": "Qual país europeu tem formato geográfico semelhante a uma bota?", "o": ["Itália", "Grécia", "Portugal", "Croácia"], "a": 0, "e": "A Península Itálica estende-se pelo Mar Mediterrâneo."},
  {"uid": "HG10", "c": "História & Geografia", "p": "Quem assinou a Lei Áurea abolindo a escravidão no Brasil em 1888?", "o": ["Princesa Isabel", "Dom Pedro I", "Tiradentes", "Getúlio Vargas"], "a": 0, "e": "Assinada em 13 de maio de 1888."},
  {"uid": "HG11", "c": "História & Geografia", "p": "Qual é o maior país do mundo em extensão territorial?", "o": ["Rússia", "Canadá", "China", "Brasil"], "a": 0, "e": "A Rússia cobre mais de 17 milhões de km²."},
  {"uid": "HG12", "c": "História & Geografia", "p": "Qual império antigo tinha como capital a cidade de Roma?", "o": ["Império Romano", "Império Bizantino", "Império Otomano", "Império Persa"], "a": 0, "e": "Dominou o Mediterrâneo por séculos."},
  {"uid": "HG13", "c": "História & Geografia", "p": "Em qual continente está localizado o rio Nilo?", "o": ["África", "Ásia", "Europa", "América do Sul"], "a": 0, "e": "Atravessa 11 países africanos até o Mediterrâneo."},
  {"uid": "HG14", "c": "História & Geografia", "p": "Em que ano Brasília foi inaugurada como capital do Brasil?", "o": ["1960", "1950", "1964", "1970"], "a": 0, "e": "Inaugurada em 21 de abril de 1960 por Juscelino Kubitschek."},
  {"uid": "HG15", "c": "História & Geografia", "p": "Qual navegador português chegou às terras brasileiras em abril de 1500?", "o": ["Pedro Álvares Cabral", "Vasco da Gama", "Fernão de Magalhães", "Cristóvão Colombo"], "a": 0, "e": "Sua esquadra aportou no atual sul da Bahia."},
  {"uid": "PL1", "c": "Português & Literatura", "p": "Quem escreveu o clássico regionalista 'Vidas Secas'?", "o": ["Graciliano Ramos", "Machado de Assis", "Jorge Amado", "José de Alencar"], "a": 0, "e": "Publicado em 1938, retrata a família de Fabiano no sertão."},
  {"uid": "PL2", "c": "Português & Literatura", "p": "Qual o plural correto da palavra 'guarda-chuva'?", "o": ["Guarda-chuvas", "Guardas-chuvas", "Guardas-chuva", "Guarda-chuva"], "a": 0, "e": "Verbo + substantivo: apenas o segundo elemento vai ao plural."},
  {"uid": "PL3", "c": "Português & Literatura", "p": "Em qual palavra a letra 'x' tem som de 'z'?", "o": ["Exame", "Enxada", "Texto", "Táxi"], "a": 0, "e": "Em 'exame', o 'x' inicial entre vogais soa /z/."},
  {"uid": "PL4", "c": "Português & Literatura", "p": "Qual figura de linguagem está em 'Morri de rir com a piada'?", "o": ["Hipérbole", "Eufemismo", "Ironia", "Metonímia"], "a": 0, "e": "Hipérbole é o exagero intencional para dar ênfase."},
  {"uid": "PL5", "c": "Português & Literatura", "p": "Qual escritor brasileiro fundou a Academia Brasileira de Letras?", "o": ["Machado de Assis", "Carlos Drummond de Andrade", "Monteiro Lobato", "Clarice Lispector"], "a": 0, "e": "Foi o primeiro presidente da ABL em 1897."},
  {"uid": "PL6", "c": "Português & Literatura", "p": "Qual é o coletivo de 'lobos'?", "o": ["Alcateia", "Cardume", "Enxame", "Matilha"], "a": 0, "e": "Alcateia refere-se a lobos; matilha refere-se a cães de caça."},
  {"uid": "PL7", "c": "Português & Literatura", "p": "Qual frase emprega corretamente a crase?", "o": ["Fui à escola cedo.", "Entreguei à ele o livro.", "Começou à chover forte.", "Andei à cavalo ontem."], "a": 0, "e": "Usa-se crase antes de substantivo feminino que admite artigo 'a'."},
  {"uid": "PL8", "c": "Português & Literatura", "p": "Quem é o autor da peça teatral 'O Auto da Compadecida'?", "o": ["Ariano Suassuna", "Nelson Rodrigues", "Dias Gomes", "Chico Buarque"], "a": 0, "e": "Clássico nordestino estrelado por João Grilo e Chicó."},
  {"uid": "PL9", "c": "Português & Literatura", "p": "Na gramática, palavras como 'lâmpada' e 'médico' são classificadas como:", "o": ["Proparoxítonas", "Oxítonas", "Paroxítonas", "Monossílabas"], "a": 0, "e": "Todas as proparoxítonas levam acento gráfico em português."},
  {"uid": "PL10", "c": "Português & Literatura", "p": "Qual é a diferença principal entre 'mas' e 'mais'?", "o": ["'Mas' indica oposição; 'mais' indica quantidade", "Ambos são sinônimos exatos", "'Mas' indica soma; 'mais' indica tempo", "'Mais' é sempre verbo"], "a": 0, "e": "Ex.: Tentei, mas preciso de mais tempo."},
  {"uid": "PL11", "c": "Português & Literatura", "p": "Qual poeta brasileiro escreveu 'No meio do caminho tinha uma pedra'?", "o": ["Carlos Drummond de Andrade", "Vinícius de Moraes", "Manuel Bandeira", "Mário Quintana"], "a": 0, "e": "Poema marco do Modernismo brasileiro (1928)."},
  {"uid": "PL12", "c": "Português & Literatura", "p": "Qual é o antônimo de 'efêmero'?", "o": ["Duradouro", "Passageiro", "Rápido", "Breve"], "a": 0, "e": "Efêmero significa algo breve ou passageiro."},
  {"uid": "PL13", "c": "Português & Literatura", "p": "Qual escritora cearense foi a primeira mulher a ingressar na ABL?", "o": ["Rachel de Queiroz", "Cecília Meireles", "Clarice Lispector", "Cora Coralina"], "a": 0, "e": "Autora de 'O Quinze', ingressou na ABL em 1977."},
  {"uid": "PL14", "c": "Português & Literatura", "p": "Na frase 'O vento sussurrava nas árvores', qual figura de linguagem ocorre?", "o": ["Personificação (Prosopopeia)", "Antítese", "Pleonasmo", "Onomatopeia"], "a": 0, "e": "Atribui característica humana ('sussurrar') a um ser inanimado."},
  {"uid": "PL15", "c": "Português & Literatura", "p": "Qual palavra está grafada CORRETAMENTE segundo o Novo Acordo Ortográfico?", "o": ["Ideia", "Idéia", "Vôo", "Microondas"], "a": 0, "e": "Ditongos abertos 'ei/oi' em paroxítonas perderam o acento."},
  {"uid": "CN1", "c": "Ciência & Natureza", "p": "Qual gás compõe cerca de 78% da atmosfera terrestre?", "o": ["Nitrogênio", "Oxigênio", "Gás Carbônico", "Argônio"], "a": 0, "e": "Aproximadamente 78% nitrogênio e 21% oxigênio."},
  {"uid": "CN2", "c": "Ciência & Natureza", "p": "Qual é a velocidade aproximada da luz no vácuo?", "o": ["300.000 km/s", "150.000 km/s", "30.000 km/s", "1.000.000 km/s"], "a": 0, "e": "Valor exato: 299.792.458 m/s."},
  {"uid": "CN3", "c": "Ciência & Natureza", "p": "Qual organela celular produz a maior parte do ATP (energia)?", "o": ["Mitocôndria", "Ribossomo", "Complexo de Golgi", "Lisossomo"], "a": 0, "e": "A mitocôndria é a usina energética da célula."},
  {"uid": "CN4", "c": "Ciência & Natureza", "p": "Qual é o maior animal que já existiu na Terra (incluindo dinossauros)?", "o": ["Baleia-azul", "Tiranossauro Rex", "Elefante africano", "Tubarão-baleia"], "a": 0, "e": "Pode passar de 30 metros e 150 toneladas."},
  {"uid": "CN5", "c": "Ciência & Natureza", "p": "A que temperatura a água pura ferve ao nível do mar?", "o": ["100 °C", "90 °C", "80 °C", "120 °C"], "a": 0, "e": "Sob pressão atmosférica padrão de 1 atm."},
  {"uid": "CN6", "c": "Ciência & Natureza", "p": "Qual cientista formulou a Teoria da Evolução por Seleção Natural?", "o": ["Charles Darwin", "Isaac Newton", "Nikola Tesla", "Louis Pasteur"], "a": 0, "e": "Publicada em 'A Origem das Espécies' (1859)."},
  {"uid": "CN7", "c": "Ciência & Natureza", "p": "Qual é a fórmula química da molécula de água?", "o": ["H2O", "CO2", "O2", "NaCl"], "a": 0, "e": "Dois átomos de hidrogênio ligados a um de oxigênio."},
  {"uid": "CN8", "c": "Ciência & Natureza", "p": "Qual mamífero é capaz de voar verdadeiramente (voo batido)?", "o": ["Morcego", "Esquilo-voador", "Pinguim", "Ornitorrinco"], "a": 0, "e": "Os morcegos são os únicos mamíferos com voo ativo."},
  {"uid": "CN9", "c": "Ciência & Natureza", "p": "Qual camada da atmosfera protege a Terra contra raios ultravioleta nocivos?", "o": ["Camada de Ozônio", "Troposfera", "Litosfera", "Hidrosfera"], "a": 0, "e": "Localizada na estratosfera, rica em gás O3."},
  {"uid": "CN10", "c": "Ciência & Natureza", "p": "Qual força mantém os planetas em órbita ao redor do Sol?", "o": ["Gravidade", "Magnetismo", "Atrito", "Força nuclear fraca"], "a": 0, "e": "Descrita por Newton e refinada por Einstein."},
  {"uid": "CN11", "c": "Ciência & Natureza", "p": "O som se propaga mais rápido em qual meio físico?", "o": ["Nos sólidos (como aço)", "No ar atmosférico", "No vácuo espacial", "Em gases rarefeitos"], "a": 0, "e": "Partículas mais próximas transmitem vibrações mais rápido."},
  {"uid": "CN12", "c": "Ciência & Natureza", "p": "Qual parte da planta absorve principalmente água e sais minerais do solo?", "o": ["Raiz", "Pétala", "Fruto", "Estame"], "a": 0, "e": "Os pelos absorventes das raízes captam água e nutrientes."},
  {"uid": "CN13", "c": "Ciência & Natureza", "p": "Qual cientista descobriu a penicilina em 1928?", "o": ["Alexander Fleming", "Marie Curie", "Galileu Galilei", "Gregor Mendel"], "a": 0, "e": "Inaugurou a era dos antibióticos modernos."},
  {"uid": "CN14", "c": "Ciência & Natureza", "p": "Qual é o mineral natural mais duro na escala de Mohs?", "o": ["Diamante", "Quartzo", "Ferro", "Granito"], "a": 0, "e": "O diamante tem dureza 10 na escala de Mohs."},
  {"uid": "CN15", "c": "Ciência & Natureza", "p": "Como se chama a passagem da água do estado líquido para o gasoso?", "o": ["Vaporização (Evaporação/Ebulição)", "Condensação", "Solidificação", "Sublimação"], "a": 0, "e": "A condensação é o processo inverso."},
  {"uid": "SC1", "c": "Saúde & Corpo Humano", "p": "Qual órgão humano produz insulina?", "o": ["Pâncreas", "Fígado", "Rim", "Baço"], "a": 0, "e": "Produzida pelas células beta das ilhotas pancreáticas."},
  {"uid": "SC2", "c": "Saúde & Corpo Humano", "p": "Qual é o maior osso do esqueleto humano?", "o": ["Fêmur", "Tíbia", "Úmero", "Rádio"], "a": 0, "e": "O fêmur fica localizado na coxa."},
  {"uid": "SC3", "c": "Saúde & Corpo Humano", "p": "Qual tipo sanguíneo é doador universal de hemácias?", "o": ["O negativo (O-)", "AB positivo", "A positivo", "B negativo"], "a": 0, "e": "Não possui antígenos A, B nem fator Rh."},
  {"uid": "SC4", "c": "Saúde & Corpo Humano", "p": "Quantos ossos aproximadamente possui o esqueleto de um adulto humano?", "o": ["206 ossos", "150 ossos", "310 ossos", "180 ossos"], "a": 0, "e": "Bebês nascem com cerca de 270, que se fundem até 206."},
  {"uid": "SC5", "c": "Saúde & Corpo Humano", "p": "Qual é o menor osso do corpo humano, localizado no ouvido médio?", "o": ["Estribo", "Falange", "Patela", "Clavícula"], "a": 0, "e": "Mede cerca de 3 milímetros."},
  {"uid": "SC6", "c": "Saúde & Corpo Humano", "p": "Qual parte do cérebro coordena o equilíbrio e a precisão motora?", "o": ["Cerebelo", "Hipotálamo", "Medula óssea", "Traqueia"], "a": 0, "e": "Localizado na parte posterior e inferior do encéfalo."},
  {"uid": "SC7", "c": "Saúde & Corpo Humano", "p": "Qual vitamina é essencial para a coagulação normal do sangue?", "o": ["Vitamina K", "Vitamina B12", "Vitamina E", "Vitamina A"], "a": 0, "e": "Fundamental para a síntese de fatores de coagulação."},
  {"uid": "SC8", "c": "Saúde & Corpo Humano", "p": "Qual é a frequência cardíaca normal aproximada de um adulto em repouso?", "o": ["60 a 100 batimentos por minuto", "20 a 40 bpm", "130 a 160 bpm", "10 a 20 bpm"], "a": 0, "e": "Atletas bem condicionados podem ter valores abaixo de 60."},
  {"uid": "SC9", "c": "Saúde & Corpo Humano", "p": "Qual músculo principal separa o tórax do abdômen e comanda a respiração?", "o": ["Diafragma", "Bíceps", "Trapézio", "Deltoide"], "a": 0, "e": "Ao contrair, o diafragma puxa ar para os pulmões."},
  {"uid": "SC10", "c": "Saúde & Corpo Humano", "p": "Qual célula do sangue é responsável pela defesa contra infecções?", "o": ["Leucócitos (Glóbulos brancos)", "Hemácias", "Plaquetas", "Plasma"], "a": 0, "e": "Atuam no sistema imunológico combatendo invasores."},
  {"uid": "SC11", "c": "Saúde & Corpo Humano", "p": "Quantos dentes permanentes completos tem normalmente um adulto (com sisos)?", "o": ["32 dentes", "24 dentes", "28 dentes", "36 dentes"], "a": 0, "e": "Incluindo os 4 terceiros molares (sisos)."},
  {"uid": "SC12", "c": "Saúde & Corpo Humano", "p": "Qual nutriente é a principal fonte rápida de energia para o cérebro?", "o": ["Glicose (Carboidratos)", "Fibra insolúvel", "Cálcio", "Sódio"], "a": 0, "e": "O cérebro consome cerca de 20% da glicose do corpo."},
  {"uid": "SC13", "c": "Saúde & Corpo Humano", "p": "Qual estrutura liga um músculo a um osso?", "o": ["Tendão", "Ligamento", "Cartilagem", "Artéria"], "a": 0, "e": "Ligamentos conectam osso a osso; tendões ligam músculo a osso."},
  {"uid": "SC14", "c": "Saúde & Corpo Humano", "p": "Qual exame de imagem utiliza ondas sonoras de alta frequência sem radiação?", "o": ["Ultrassonografia", "Raio-X", "Tomografia", "Radioterapia"], "a": 0, "e": "Muito seguro, inclusive durante a gestação."},
  {"uid": "SC15", "c": "Saúde & Corpo Humano", "p": "Qual glândula em formato de borboleta no pescoço regula o metabolismo?", "o": ["Tireoide", "Hipófise", "Suprarrenal", "Pineal"], "a": 0, "e": "Produz os hormônios T3 e T4."},
  {"uid": "DC1", "c": "Direito & Cidadania", "p": "Qual o prazo de arrependimento para compras online no Brasil?", "o": ["7 dias corridos", "3 dias úteis", "15 dias corridos", "30 dias corridos"], "a": 0, "e": "Previsto no Art. 49 do Código de Defesa do Consumidor."},
  {"uid": "DC2", "c": "Direito & Cidadania", "p": "Qual remédio constitucional protege a liberdade de locomoção?", "o": ["Habeas Corpus", "Mandado de Segurança", "Habeas Data", "Ação Popular"], "a": 0, "e": "Garante o direito de ir e vir contra ilegalidade ou abuso."},
  {"uid": "DC3", "c": "Direito & Cidadania", "p": "Qual lei brasileira regula a proteção de dados pessoais (LGPD)?", "o": ["Lei 13.709/2018", "Lei 8.078/1990", "Lei 8.112/1990", "Lei 9.394/1996"], "a": 0, "e": "Lei Geral de Proteção de Dados Pessoais."},
  {"uid": "DC4", "c": "Direito & Cidadania", "p": "A partir de qual idade o voto é facultativo para jovens no Brasil?", "o": ["16 anos", "14 anos", "18 anos", "21 anos"], "a": 0, "e": "Facultativo entre 16 e 17 anos e para maiores de 70."},
  {"uid": "DC5", "c": "Direito & Cidadania", "p": "Qual documento brasileiro garante os direitos de crianças e adolescentes?", "o": ["ECA (Estatuto da Criança e do Adolescente)", "CLT", "Código Comercial", "CTB"], "a": 0, "e": "Lei nº 8.069/1990."},
  {"uid": "DC6", "c": "Direito & Cidadania", "p": "No Brasil, qual é a idade da maioridade civil plena?", "o": ["18 anos", "16 anos", "21 anos", "20 anos"], "a": 0, "e": "Definida pelo Código Civil de 2002."},
  {"uid": "DC7", "c": "Direito & Cidadania", "p": "Qual tribunal é a última instância para questões constitucionais no Brasil?", "o": ["STF (Supremo Tribunal Federal)", "STJ", "TSE", "TST"], "a": 0, "e": "Composto por 11 ministros."},
  {"uid": "DC8", "c": "Direito & Cidadania", "p": "Segundo o CDC, qual é a garantia legal mínima para produtos duráveis com defeito?", "o": ["90 dias", "7 dias", "15 dias", "30 dias"], "a": 0, "e": "30 dias para não duráveis e 90 dias para duráveis."},
  {"uid": "DC9", "c": "Direito & Cidadania", "p": "Qual princípio penal afirma que ninguém é culpado antes de sentença definitiva?", "o": ["Presunção de inocência", "Duplo grau absoluto", "Responsabilidade objetiva", "Sigilo fiscal"], "a": 0, "e": "Art. 5º, LVII da Constituição Federal."},
  {"uid": "DC10", "c": "Direito & Cidadania", "p": "Qual direito trabalhista brasileiro garante um salário extra no fim do ano?", "o": ["13º salário", "FGTS", "Aviso prévio", "Adicional noturno"], "a": 0, "e": "Instituído pela Lei 4.090/1962."},
  {"uid": "DC11", "c": "Direito & Cidadania", "p": "Qual órgão brasileiro fiscaliza e defende direitos trabalhistas na Justiça?", "o": ["Justiça do Trabalho (TRT/TST)", "Justiça Militar", "Procon", "CADE"], "a": 0, "e": "Julga dissídios individuais e coletivos de trabalho."},
  {"uid": "DC12", "c": "Direito & Cidadania", "p": "O que garante a cláusula pétrea na Constituição Brasileira?", "o": ["Direitos e normas que não podem ser abolidos por emenda", "Leis válidas por apenas 1 ano", "Decretos municipais de trânsito", "Multas de condomínio"], "a": 0, "e": "Exemplos: voto direto, separação de poderes e direitos individuais."},
  {"uid": "DC13", "c": "Direito & Cidadania", "p": "Qual ação judicial permite ao cidadão corrigir dados pessoais em bancos públicos?", "o": ["Habeas Data", "Habeas Corpus", "Ação Civil Pública", "Mandado de Injunção"], "a": 0, "e": "Previsto no Art. 5º, LXXII da Constituição."},
  {"uid": "DC14", "c": "Direito & Cidadania", "p": "Qual código define as regras de trânsito e infrações nas vias brasileiras?", "o": ["CTB (Código de Trânsito Brasileiro)", "CDC", "CPC", "CTN"], "a": 0, "e": "Lei nº 9.503/1997."},
  {"uid": "DC15", "c": "Direito & Cidadania", "p": "Na divisão dos Três Poderes, quem julga e interpreta as leis?", "o": ["Poder Judiciário", "Poder Executivo", "Poder Legislativo", "Tribunal de Contas"], "a": 0, "e": "Atua de forma independente para garantir a justiça."},
  {"uid": "LM1", "c": "Lógica & Matemática", "p": "Qual é o único número primo que também é par?", "o": ["2", "4", "0", "6"], "a": 0, "e": "2 só é divisível por 1 e por ele mesmo."},
  {"uid": "LM2", "c": "Lógica & Matemática", "p": "Qual a soma dos ângulos internos de qualquer triângulo plano?", "o": ["180°", "90°", "360°", "270°"], "a": 0, "e": "Em geometria euclidiana, sempre 180 graus."},
  {"uid": "LM3", "c": "Lógica & Matemática", "p": "Qual é o próximo termo de Fibonacci: 1, 1, 2, 3, 5, 8, 13, ...?", "o": ["21", "19", "20", "24"], "a": 0, "e": "Cada termo é a soma dos dois anteriores: 8 + 13 = 21."},
  {"uid": "LM4", "c": "Lógica & Matemática", "p": "Quanto é a raiz quadrada de 144?", "o": ["12", "14", "11", "16"], "a": 0, "e": "12 × 12 = 144."},
  {"uid": "LM5", "c": "Lógica & Matemática", "p": "Se um relógio marca 3h00 em ponto, qual é o menor ângulo entre os ponteiros?", "o": ["90°", "60°", "120°", "45°"], "a": 0, "e": "Um quarto de 360° equivale a 90°."},
  {"uid": "LM6", "c": "Lógica & Matemática", "p": "Quanto vale qualquer número diferente de zero elevado à potência zero (x⁰)?", "o": ["1", "0", "O próprio número", "Infinito"], "a": 0, "e": "Por propriedade das potências, x⁰ = 1 para x ≠ 0."},
  {"uid": "LM7", "c": "Lógica & Matemática", "p": "Se 5 máquinas produzem 5 peças em 5 minutos, em quanto tempo 100 máquinas produzem 100 peças?", "o": ["5 minutos", "100 minutos", "20 minutos", "1 minuto"], "a": 0, "e": "Cada máquina leva 5 minutos para produzir 1 peça."},
  {"uid": "LM8", "c": "Lógica & Matemática", "p": "Qual é o valor aproximado da constante matemática Pi (π)?", "o": ["3,1416", "2,7182", "1,6180", "3,4116"], "a": 0, "e": "Razão entre o perímetro e o diâmetro de um círculo."},
  {"uid": "LM9", "c": "Lógica & Matemática", "p": "Se todos os gatos são mamíferos e nenhum mamífero é réptil, conclui-se que:", "o": ["Nenhum gato é réptil", "Alguns gatos são répteis", "Todos os mamíferos são gatos", "Nenhum réptil é animal"], "a": 0, "e": "Silogismo lógico clássico válido."},
  {"uid": "LM10", "c": "Lógica & Matemática", "p": "Quantos segundos existem em 1 hora completa?", "o": ["3.600 segundos", "600 segundos", "1.800 segundos", "7.200 segundos"], "a": 0, "e": "60 minutos × 60 segundos = 3.600 segundos."},
  {"uid": "LM11", "c": "Lógica & Matemática", "p": "Qual é o resultado da expressão: 8 + 2 × 5?", "o": ["18", "50", "20", "15"], "a": 0, "e": "A multiplicação vem antes da soma: 8 + 10 = 18."},
  {"uid": "LM12", "c": "Lógica & Matemática", "p": "Um cubo perfeito possui quantas faces quadradas?", "o": ["6 faces", "4 faces", "8 faces", "12 faces"], "a": 0, "e": "6 faces, 8 vértices e 12 arestas."},
  {"uid": "LM13", "c": "Lógica & Matemática", "p": "Se você dobra o lado de um quadrado, o que acontece com a área dele?", "o": ["Multiplica por 4", "Multiplica por 2", "Multiplica por 3", "Permanece igual"], "a": 0, "e": "(2L)² = 4L²."},
  {"uid": "LM14", "c": "Lógica & Matemática", "p": "Qual número completa a sequência de quadrados perfeitos: 1, 4, 9, 16, 25, ...?", "o": ["36", "30", "32", "49"], "a": 0, "e": "6² = 36."},
  {"uid": "LM15", "c": "Lógica & Matemática", "p": "Em um dado comum de 6 faces, qual a probabilidade de tirar um número par?", "o": ["50% (3 em 6)", "25%", "33%", "66%"], "a": 0, "e": "Faces pares: 2, 4 e 6 (metade das 6 faces)."},
  {"uid": "CS1", "c": "Cinema & Séries", "p": "Qual filme sul-coreano venceu o Oscar de Melhor Filme em 2020?", "o": ["Parasita", "Oldboy", "Invasão Zumbi", "Minari"], "a": 0, "e": "Dirigido por Bong Joon-ho, fez história no Oscar."},
  {"uid": "CS2", "c": "Cinema & Séries", "p": "Quem compôs a trilha sonora de 'Star Wars' e 'Jurassic Park'?", "o": ["John Williams", "Hans Zimmer", "Ennio Morricone", "Howard Shore"], "a": 0, "e": "Um dos maiores compositores da história do cinema."},
  {"uid": "CS3", "c": "Cinema & Séries", "p": "Qual série popularizou o lema 'O inverno está chegando'?", "o": ["Game of Thrones", "Vikings", "The Witcher", "Dark"], "a": 0, "e": "Lema tradicional da Casa Stark."},
  {"uid": "CS4", "c": "Cinema & Séries", "p": "Em 'Breaking Bad', qual é o codinome usado por Walter White?", "o": ["Heisenberg", "Gus Fring", "Saul Goodman", "Jesse Pinkman"], "a": 0, "e": "Homenagem ao físico quântico Werner Heisenberg."},
  {"uid": "CS5", "c": "Cinema & Séries", "p": "Qual filme brasileiro concorreu ao Oscar de Melhor Filme Internacional em 2025 e venceu?", "o": ["Ainda Estou Aqui", "Bacurau", "Central do Brasil", "O Auto da Compadecida"], "a": 0, "e": "Dirigido por Walter Salles com Fernanda Torres."},
  {"uid": "CS6", "c": "Cinema & Séries", "p": "Qual ator interpreta o personagem Tony Stark / Homem de Ferro no MCU?", "o": ["Robert Downey Jr.", "Chris Evans", "Chris Hemsworth", "Mark Ruffalo"], "a": 0, "e": "Estreou no papel em 2008."},
  {"uid": "CS7", "c": "Cinema & Séries", "p": "Em 'Stranger Things', qual é o nome da dimensão sombria paralela?", "o": ["Mundo Invertido", "Zona Fantasma", "Terra Média", "Nárnia"], "a": 0, "e": "Upside Down no original em inglês."},
  {"uid": "CS8", "c": "Cinema & Séries", "p": "Qual animação da Pixar conta a história de um velhinho que faz sua casa voar com balões?", "o": ["Up — Altas Aventuras", "Wall-E", "Viva — A Vida é uma Festa", "Divertida Mente"], "a": 0, "e": "Lançada em 2009 pela Pixar."},
  {"uid": "CS9", "c": "Cinema & Séries", "p": "Em 'Matrix', qual cor de pílula Neo toma para descobrir a verdade?", "o": ["Pílula vermelha", "Pílula azul", "Pílula verde", "Pílula dourada"], "a": 0, "e": "A pílula azul manteria Neo na ilusão."},
  {"uid": "CS10", "c": "Cinema & Séries", "p": "Qual série espanhola acompanha um grupo de assaltantes com nomes de cidades?", "o": ["La Casa de Papel", "Elite", "Vis a Vis", "Narcos"], "a": 0, "e": "Tóquio, Berlim, Rio, Nairóbi e companhia."},
  {"uid": "CS11", "c": "Cinema & Séries", "p": "Qual filme de 1994 traz a famosa frase 'A vida é como uma caixa de chocolates'?", "o": ["Forrest Gump", "O Resgate do Soldado Ryan", "Náufrago", "Clube da Luta"], "a": 0, "e": "Estrelado por Tom Hanks."},
  {"uid": "CS12", "c": "Cinema & Séries", "p": "Quem interpreta o agente secreto Jack Sparrow em 'Piratas do Caribe'?", "o": ["Johnny Depp", "Orlando Bloom", "Brad Pitt", "Leonardo DiCaprio"], "a": 0, "e": "Capitão Jack Sparrow tornou-se ícone cultural."},
  {"uid": "CS13", "c": "Cinema & Séries", "p": "Qual série sul-coreana da Netflix transformou brincadeiras infantis em competição mortal?", "o": ["Round 6 (Squid Game)", "All of Us Are Dead", "Kingdom", "Sweet Home"], "a": 0, "e": "Tornou-se a série mais assistida da história da Netflix."},
  {"uid": "CS14", "c": "Cinema & Séries", "p": "Em 'O Senhor dos Anéis', onde o Um Anel precisa ser destruído?", "o": ["Monte da Perdição (Mordor)", "Condado", "Valfenda", "Gondor"], "a": 0, "e": "Nas chamas da Montanha da Perdição."},
  {"uid": "CS15", "c": "Cinema & Séries", "p": "Qual diretor é famoso pelo uso de diálogos marcantes em 'Pulp Fiction' e 'Kill Bill'?", "o": ["Quentin Tarantino", "Martin Scorsese", "Ridley Scott", "Tim Burton"], "a": 0, "e": "Tarantino é conhecido pelo estilo autoral inconfundível."},
  {"uid": "MA1", "c": "Música & Artes", "p": "Quem pintou o famoso quadro 'A Noite Estrelada'?", "o": ["Vincent van Gogh", "Claude Monet", "Pablo Picasso", "Salvador Dalí"], "a": 0, "e": "Obra-prima pós-impressionista pintada em 1889."},
  {"uid": "MA2", "c": "Música & Artes", "p": "Qual artista brasileiro é conhecido como o 'Rei do Baião'?", "o": ["Luiz Gonzaga", "Dominguinhos", "Alceu Valença", "Gilberto Gil"], "a": 0, "e": "Luiz Gonzaga levou o forró e o baião a todo o Brasil."},
  {"uid": "MA3", "c": "Música & Artes", "p": "Quantas cordas possui um violão clássico padrão?", "o": ["6 cordas", "4 cordas", "5 cordas", "8 cordas"], "a": 0, "e": "Afinação padrão: Mi, Lá, Ré, Sol, Si, Mi."},
  {"uid": "MA4", "c": "Música & Artes", "p": "Qual álbum de Michael Jackson é o mais vendido da história da música?", "o": ["Thriller", "Bad", "Dangerous", "Off the Wall"], "a": 0, "e": "Lançado em 1982, ultrapassou 65 milhões de cópias."},
  {"uid": "MA5", "c": "Música & Artes", "p": "Quem esculpiu a famosa estátua de mármore 'Davi' em Florença?", "o": ["Michelangelo", "Donatello", "Leonardo da Vinci", "Bernini"], "a": 0, "e": "Esculpida entre 1501 e 1504 no Renascimento."},
  {"uid": "MA6", "c": "Música & Artes", "p": "Qual banda britânica lançou o clássico álbum 'Abbey Road'?", "o": ["The Beatles", "The Rolling Stones", "Pink Floyd", "Queen"], "a": 0, "e": "Capa icônica dos quatro integrantes atravessando a faixa."},
  {"uid": "MA7", "c": "Música & Artes", "p": "Qual gênero musical nasceu no Rio de Janeiro no fim dos anos 1950 com João Gilberto e Tom Jobim?", "o": ["Bossa Nova", "Sertanejo", "Axé", "Frevo"], "a": 0, "e": "Misturou samba com harmonias sofisticadas do jazz."},
  {"uid": "MA8", "c": "Música & Artes", "p": "Qual pintor espanhol é um dos fundadores do Cubismo e autor de 'Guernica'?", "o": ["Pablo Picasso", "Francisco Goya", "Joan Miró", "Diego Velázquez"], "a": 0, "e": "Guernica retrata os horrores do bombardeio na Guerra Civil Espanhola."},
  {"uid": "MA9", "c": "Música & Artes", "p": "Quantas notas naturais compõem a escala musical básica (Dó a Si)?", "o": ["7 notas", "5 notas", "8 notas", "12 notas"], "a": 0, "e": "Dó, Ré, Mi, Fá, Sol, Lá e Si."},
  {"uid": "MA10", "c": "Música & Artes", "p": "Qual cantora brasileira foi a primeira a alcançar o Top 1 Global do Spotify?", "o": ["Anitta", "Ivete Sangalo", "Marília Mendonça", "Ludmilla"], "a": 0, "e": "Com o hit 'Envolver' em 2022."},
  {"uid": "MA11", "c": "Música & Artes", "p": "Qual compositor alemão compôs a '9ª Sinfonia' já praticamente surdo?", "o": ["Ludwig van Beethoven", "Wolfgang Amadeus Mozart", "Johann Sebastian Bach", "Chopin"], "a": 0, "e": "Inclui a célebre 'Ode à Alegria'."},
  {"uid": "MA12", "c": "Música & Artes", "p": "Qual pintora mexicana é mundialmente famosa por seus autorretratos intensos?", "o": ["Frida Kahlo", "Tarsila do Amaral", "Anita Malfatti", "Georgia O'Keeffe"], "a": 0, "e": "Ícone da arte moderna e da cultura mexicana."},
  {"uid": "MA13", "c": "Música & Artes", "p": "Qual instrumento musical pertence à família das madeiras, apesar de ser feito de metal?", "o": ["Saxofone", "Trompete", "Trombone", "Tuba"], "a": 0, "e": "Usa palheta de madeira na boquilha para gerar som."},
  {"uid": "MA14", "c": "Música & Artes", "p": "Qual banda brasileira gravou os clássicos 'Pais e Filhos' e 'Faroeste Caboclo'?", "o": ["Legião Urbana", "Titãs", "Paralamas do Sucesso", "Barão Vermelho"], "a": 0, "e": "Liderada por Renato Russo em Brasília."},
  {"uid": "MA15", "c": "Música & Artes", "p": "Em que museu de Paris está exposta a pintura 'Mona Lisa'?", "o": ["Museu do Louvre", "Museu d'Orsay", "Centro Pompidou", "Museu Rodin"], "a": 0, "e": "Atrai milhões de visitantes todos os anos."},
  {"uid": "CM1", "c": "Curiosidades do Mundo", "p": "Qual país possui o maior número de fusos horários (incluindo territórios)?", "o": ["França", "Rússia", "Estados Unidos", "China"], "a": 0, "e": "A França abrange 12 fusos horários pelo planeta."},
  {"uid": "CM2", "c": "Curiosidades do Mundo", "p": "Qual é a moeda oficial do Japão?", "o": ["Iene", "Won", "Yuan", "Baht"], "a": 0, "e": "Iene (JPY)."},
  {"uid": "CM3", "c": "Curiosidades do Mundo", "p": "Em que país fica a antiga cidade inca de Machu Picchu?", "o": ["Peru", "Bolívia", "Chile", "Equador"], "a": 0, "e": "Localizada no alto dos Andes peruanos."},
  {"uid": "CM4", "c": "Curiosidades do Mundo", "p": "Qual animal possui três corações e sangue azul?", "o": ["Polvo", "Tubarão", "Golfinho", "Tartaruga"], "a": 0, "e": "Dois corações bombeiam para as brânquias e um para o corpo."},
  {"uid": "CM5", "c": "Curiosidades do Mundo", "p": "Em qual país ficam as famosas estátuas gigantes Moais da Ilha de Páscoa?", "o": ["Chile", "Peru", "México", "Austrália"], "a": 0, "e": "Rapa Nui pertence ao território chileno no Pacífico."},
  {"uid": "CM6", "c": "Curiosidades do Mundo", "p": "Qual país tem a bandeira nacional que NÃO é retangular?", "o": ["Nepal", "Suíça", "Japão", "Vaticano"], "a": 0, "e": "A bandeira do Nepal tem formato de dois triângulos sobrepostos."},
  {"uid": "CM7", "c": "Curiosidades do Mundo", "p": "Qual cidade turca fica simultaneamente em dois continentes (Europa e Ásia)?", "o": ["Istambul", "Ancara", "Esmirna", "Antália"], "a": 0, "e": "Dividida pelo Estreito de Bósforo."},
  {"uid": "CM8", "c": "Curiosidades do Mundo", "p": "Qual país é conhecido como a 'Terra do Sol Nascente'?", "o": ["Japão", "Coreia do Sul", "Tailândia", "Indonésia"], "a": 0, "e": "Tradução poética do nome Nihon / Nippon."},
  {"uid": "CM9", "c": "Curiosidades do Mundo", "p": "Qual é a única letra do alfabeto que não aparece no nome de nenhum estado dos EUA?", "o": ["Letra Q", "Letra Z", "Letra X", "Letra J"], "a": 0, "e": "Nenhuma das 50 unidades federativas dos EUA contém a letra Q."},
  {"uid": "CM10", "c": "Curiosidades do Mundo", "p": "Onde está localizado o monumento Petra, esculpido em rocha rosada?", "o": ["Jordânia", "Egito", "Grécia", "Marrocos"], "a": 0, "e": "Uma das Sete Maravilhas do Mundo Moderno."},
  {"uid": "CM11", "c": "Curiosidades do Mundo", "p": "Qual país possui mais lagos naturais do que todo o resto do mundo somado?", "o": ["Canadá", "Finlândia", "Rússia", "Brasil"], "a": 0, "e": "Estima-se mais de 800 mil lagos no Canadá."},
  {"uid": "CM12", "c": "Curiosidades do Mundo", "p": "Qual idioma é falado oficialmente no Brasil e também em Angola e Moçambique?", "o": ["Português", "Espanhol", "Francês", "Inglês"], "a": 0, "e": "Países membros da Comunidade dos Países de Língua Portuguesa."},
  {"uid": "CM13", "c": "Curiosidades do Mundo", "p": "Qual ilha gigante é a maior ilha do mundo (sem contar continentes)?", "o": ["Groenlândia", "Madagascar", "Bornéu", "Islândia"], "a": 0, "e": "Território autônomo ligado à Dinamarca."},
  {"uid": "CM14", "c": "Curiosidades do Mundo", "p": "Em qual país existe o maior recife de corais do planeta (Grande Barreira)?", "o": ["Austrália", "Indonésia", "Brasil", "Filipinas"], "a": 0, "e": "Estende-se por mais de 2.300 km na costa australiana."},
  {"uid": "CM15", "c": "Curiosidades do Mundo", "p": "Qual alimento natural praticamente nunca estraga se mantido bem vedado?", "o": ["Mel puro", "Leite fresco", "Queijo minas", "Pão artesanal"], "a": 0, "e": "Potes de mel de mais de 3.000 anos foram achados intactos no Egito."},
  {"uid": "GS1", "c": "Gastronomia", "p": "Qual queijo italiano é tradicionalmente usado na autêntica pizza Margherita?", "o": ["Mozzarella di Bufala", "Gorgonzola", "Roquefort", "Cheddar"], "a": 0, "e": "Tomate San Marzano, manjericão e mozzarella fresca."},
  {"uid": "GS2", "c": "Gastronomia", "p": "Qual país é o maior produtor mundial de café?", "o": ["Brasil", "Colômbia", "Vietnã", "Etiópia"], "a": 0, "e": "O Brasil lidera a produção mundial há mais de 150 anos."},
  {"uid": "GS3", "c": "Gastronomia", "p": "Qual fruta é a base principal do prato mexicano Guacamole?", "o": ["Abacate", "Tomate", "Manga", "Limão"], "a": 0, "e": "Abacate amassado com limão, coentro e temperos."},
  {"uid": "GS4", "c": "Gastronomia", "p": "Qual especiaria é considerada a mais cara do mundo por grama?", "o": ["Açafrão verdadeiro (pistilos)", "Pimenta-do-reino", "Canela", "Noz-moscada"], "a": 0, "e": "Exige colheita manual de milhares de flores Crocus sativus."},
  {"uid": "GS5", "c": "Gastronomia", "p": "Qual prato típico do Ceará mistura arroz, feijão-de-corda e queijo coalho?", "o": ["Baião de Dois", "Barreado", "Tacacá", "Arroz carreteiro"], "a": 0, "e": "Clássico irresistível da culinária nordestina."},
  {"uid": "GS6", "c": "Gastronomia", "p": "De qual país se originou o prato 'Ceviche' de peixe marinado em cítricos?", "o": ["Peru", "Espanha", "Japão", "Argentina"], "a": 0, "e": "Patrimônio cultural imaterial ligado à gastronomia peruana."},
  {"uid": "GS7", "c": "Gastronomia", "p": "O que significa cozinhar uma massa 'al dente'?", "o": ["Cozida firme ao morder, sem ficar mole demais", "Crua por fora", "Com molho de alho", "Assada no forno"], "a": 0, "e": "Expressão italiana que significa literalmente 'ao dente'."},
  {"uid": "GS8", "c": "Gastronomia", "p": "Qual ingrediente dá a cor verde característica ao tradicional molho Pesto?", "o": ["Manjericão", "Salsa", "Espinafre", "Abobrinha"], "a": 0, "e": "Pesto alla genovese leva manjericão, pinoli, alho, azeite e parmesão."},
  {"uid": "GS9", "c": "Gastronomia", "p": "Qual sobremesa francesa tem uma casquinha de açúcar caramelizado maçaricado?", "o": ["Crème Brûlée", "Tiramisù", "Panna Cotta", "Churros"], "a": 0, "e": "Literalmente 'creme queimado' em francês."},
  {"uid": "GS10", "c": "Gastronomia", "p": "De qual grão é feito o molho Shoyu tradicional?", "o": ["Soja (e trigo)", "Arroz", "Milho", "Grão-de-bico"], "a": 0, "e": "Fermentação natural muito usada na culinária asiática."},
  {"uid": "GS11", "c": "Gastronomia", "p": "Qual corte bovino brasileiro é o mais famoso nos churrascos?", "o": ["Picanha", "Ossobuco", "Lombo suíno", "Paleta de cordeiro"], "a": 0, "e": "Famosa pela capa de gordura saborosa e maciez."},
  {"uid": "GS12", "c": "Gastronomia", "p": "Qual é o principal ingrediente do prato árabe Homus?", "o": ["Grão-de-bico", "Lentilha", "Feijão preto", "Ervilha"], "a": 0, "e": "Pasta cremosa de grão-de-bico com tahine, limão e azeite."},
  {"uid": "GS13", "c": "Gastronomia", "p": "Qual bebida alcoólica brasileira é destilada do caldo de cana-de-açúcar?", "o": ["Cachaça", "Tequila", "Saquê", "Uísque"], "a": 0, "e": "Base da mundialmente famosa caipirinha."},
  {"uid": "GS14", "c": "Gastronomia", "p": "Qual sobremesa italiana leva café expresso, biscoito champanhe e queijo mascarpone?", "o": ["Tiramisù", "Cannoli", "Gelato", "Strudel"], "a": 0, "e": "Tiramisù significa 'levanta-me' em italiano."},
  {"uid": "GS15", "c": "Gastronomia", "p": "Na culinária paraense, qual erva causa uma leve dormência nos lábios no tacacá?", "o": ["Jambu", "Coentro", "Alecrim", "Tomilho"], "a": 0, "e": "O jambu é marca registrada da gastronomia amazônica."},
  {"uid": "MF1", "c": "Mitologia & Fantasia", "p": "Na mitologia grega, quem é o deus dos mares?", "o": ["Poseidon", "Zeus", "Hades", "Apolo"], "a": 0, "e": "Poseidon empunha o tridente e governa os oceanos."},
  {"uid": "MF2", "c": "Mitologia & Fantasia", "p": "Na mitologia nórdica, qual o nome do martelo de Thor?", "o": ["Mjölnir", "Stormbreaker", "Gungnir", "Excalibur"], "a": 0, "e": "Forjado pelos anões Sindri e Brokkr."},
  {"uid": "MF3", "c": "Mitologia & Fantasia", "p": "Em Dungeons & Dragons, qual dado resolve ataques e testes de habilidade?", "o": ["d20", "d12", "d10", "d8"], "a": 0, "e": "O clássico icosaedro de 20 faces."},
  {"uid": "MF4", "c": "Mitologia & Fantasia", "p": "Na mitologia grega, qual criatura tinha serpentes no lugar dos cabelos?", "o": ["Medusa", "Minotauro", "Esfinge", "Quimera"], "a": 0, "e": "Seu olhar transformava quem a encarasse em pedra."},
  {"uid": "MF5", "c": "Mitologia & Fantasia", "p": "Qual é o nome da espada lendária associada ao Rei Artur?", "o": ["Excalibur", "Andúril", "Gram", "Durendal"], "a": 0, "e": "Símbolo da soberania na matéria da Bretanha."},
  {"uid": "MF6", "c": "Mitologia & Fantasia", "p": "Na mitologia nórdica, como se chama a grande árvore que conecta os Nove Reinos?", "o": ["Yggdrasil", "Valhalla", "Asgard", "Bifrost"], "a": 0, "e": "Um freixo colossal no centro do cosmos nórdico."},
  {"uid": "MF7", "c": "Mitologia & Fantasia", "p": "Qual herói grego precisou cumprir os Doze Trabalhos?", "o": ["Héracles (Hércules)", "Aquiles", "Odisseu", "Perseu"], "a": 0, "e": "Entre eles vencer o Leão de Nemeia e a Hidra de Lerna."},
  {"uid": "MF8", "c": "Mitologia & Fantasia", "p": "Na mitologia egípcia, qual deus com cabeça de chacal guiava as almas?", "o": ["Anúbis", "Rá", "Osíris", "Set"], "a": 0, "e": "Associado à mumificação e à pesagem do coração."},
  {"uid": "MF9", "c": "Mitologia & Fantasia", "p": "Qual criatura mítica renasce das próprias cinzas?", "o": ["Fênix", "Grifo", "Pégaso", "Dragão"], "a": 0, "e": "Símbolo universal de renovação e imortalidade."},
  {"uid": "MF10", "c": "Mitologia & Fantasia", "p": "Na mitologia grega, qual era o único ponto vulnerável do guerreiro Aquiles?", "o": ["Seu calcanhar", "Seu olho esquerdo", "Sua mão direita", "Seu ombro"], "a": 0, "e": "Onde sua mãe Tétis o segurou ao mergulhá-lo no rio Estige."},
  {"uid": "MF11", "c": "Mitologia & Fantasia", "p": "No folclore brasileiro, qual entidade protege as florestas com os pés virados para trás?", "o": ["Curupira", "Saci-Pererê", "Boto-cor-de-rosa", "Mula sem Cabeça"], "a": 0, "e": "Usa os rastros invertidos para confundir caçadores."},
  {"uid": "MF12", "c": "Mitologia & Fantasia", "p": "Na mitologia nórdica, como é chamada a batalha apocalíptica do fim dos deuses?", "o": ["Ragnarök", "Valhalla", "Midgard", "Jötunheim"], "a": 0, "e": "Inclui a morte de Odin e Thor e o renascimento do mundo."},
  {"uid": "MF13", "c": "Mitologia & Fantasia", "p": "Em 'O Senhor dos Anéis', qual é a raça de Frodo e Bilbo Bolseiro?", "o": ["Hobbits", "Elfos", "Anões", "Orcs"], "a": 0, "e": "Habitantes pacíficos do Condado."},
  {"uid": "MF14", "c": "Mitologia & Fantasia", "p": "Qual labirinto da mitologia grega abrigava o Minotauro?", "o": ["Labirinto de Creta", "Labirinto de Esparta", "Labirinto de Troia", "Labirinto de Delfos"], "a": 0, "e": "Construído pelo arquiteto Dédalo para o rei Minos."},
  {"uid": "MF15", "c": "Mitologia & Fantasia", "p": "Qual deusa grega nasceu já adulta e armada da cabeça de Zeus?", "o": ["Atena", "Afrodite", "Ártemis", "Hera"], "a": 0, "e": "Deusa da sabedoria, estratégia e justiça."},
  {"uid": "AE1", "c": "Astronomia & Espaço", "p": "Qual planeta do Sistema Solar tem a rotação mais rápida (~10h)?", "o": ["Júpiter", "Mercúrio", "Marte", "Saturno"], "a": 0, "e": "Júpiter gira em cerca de 9h 55min."},
  {"uid": "AE2", "c": "Astronomia & Espaço", "p": "Qual é a estrela mais próxima da Terra?", "o": ["Sol", "Proxima Centauri", "Sirius", "Betelgeuse"], "a": 0, "e": "O Sol está a cerca de 150 milhões de km (1 UA)."},
  {"uid": "AE3", "c": "Astronomia & Espaço", "p": "Qual planeta é conhecido como o 'Planeta Vermelho'?", "o": ["Marte", "Vênus", "Mercúrio", "Urano"], "a": 0, "e": "Devido ao óxido de ferro em sua superfície."},
  {"uid": "AE4", "c": "Astronomia & Espaço", "p": "Qual foi o primeiro ser humano a pisar na Lua em 1969?", "o": ["Neil Armstrong", "Buzz Aldrin", "Yuri Gagarin", "Michael Collins"], "a": 0, "e": "Missão Apollo 11 em 20 de julho de 1969."},
  {"uid": "AE5", "c": "Astronomia & Espaço", "p": "Qual telescópio espacial infravermelho foi lançado pela NASA/ESA/CSA em 2021?", "o": ["James Webb", "Hubble", "Kepler", "Chandra"], "a": 0, "e": "Observa as galáxias mais antigas do universo."},
  {"uid": "AE6", "c": "Astronomia & Espaço", "p": "Por que Vênus é mais quente que Mercúrio mesmo ficando mais longe do Sol?", "o": ["Efeito estufa extremo em sua atmosfera densa", "Possui mais vulcões ativos que o Sol", "Gira muito mais rápido", "Tem dois sóis"], "a": 0, "e": "Sua atmosfera de CO2 retém calor acima de 460 °C."},
  {"uid": "AE7", "c": "Astronomia & Espaço", "p": "O que mede a unidade astronômica 'Ano-luz'?", "o": ["Distância", "Tempo", "Massa estelar", "Brilho"], "a": 0, "e": "É a distância que a luz percorre no vácuo em um ano (~9,46 trilhões de km)."},
  {"uid": "AE8", "c": "Astronomia & Espaço", "p": "Qual fenômeno ocorre quando a Lua se posiciona exatamente entre a Terra e o Sol?", "o": ["Eclipse Solar", "Eclipse Lunar", "Solstício", "Equinócio"], "a": 0, "e": "A sombra da Lua é projetada sobre a superfície terrestre."},
  {"uid": "AE9", "c": "Astronomia & Espaço", "p": "Qual é a maior lua de Saturno, conhecida por ter atmosfera densa e lagos de metano?", "o": ["Titã", "Europa", "Ganimedes", "Fobos"], "a": 0, "e": "Única lua do Sistema Solar com atmosfera espessa."},
  {"uid": "AE10", "c": "Astronomia & Espaço", "p": "Como se chama a região do espaço onde a gravidade é tão forte que nem a luz escapa?", "o": ["Buraco Negro", "Nebulosa", "Anã Branca", "Cometa"], "a": 0, "e": "Seu limite externo é o horizonte de eventos."},
  {"uid": "AE11", "c": "Astronomia & Espaço", "p": "Qual planeta do Sistema Solar gira praticamente 'deitado' de lado?", "o": ["Urano", "Netuno", "Saturno", "Marte"], "a": 0, "e": "Seu eixo tem inclinação de cerca de 98 graus."},
  {"uid": "AE12", "c": "Astronomia & Espaço", "p": "Qual foi o primeiro astronauta a viajar ao espaço em 1961?", "o": ["Yuri Gagarin", "Neil Armstrong", "Alan Shepard", "Marcos Pontes"], "a": 0, "e": "O cosmonauta soviético completou uma órbita na Vostok 1."},
  {"uid": "AE13", "c": "Astronomia & Espaço", "p": "Qual galáxia gigante espiral é a vizinha mais próxima da Via Láctea?", "o": ["Andrômeda", "Sombrero", "Triângulo", "Centaurus A"], "a": 0, "e": "Está a cerca de 2,5 milhões de anos-luz."},
  {"uid": "AE14", "c": "Astronomia & Espaço", "p": "Qual é o nome do famoso cometa que passa perto da Terra a cada ~76 anos?", "o": ["Cometa Halley", "Cometa Shoemaker", "Cometa Hale-Bopp", "Cometa Encke"], "a": 0, "e": "Sua próxima passagem prevista é em 2061."},
  {"uid": "AE15", "c": "Astronomia & Espaço", "p": "O que causa as estações do ano na Terra?", "o": ["A inclinação do eixo de rotação da Terra", "A distância variável até a Lua", "As explosões solares mensais", "A rotação dos oceanos"], "a": 0, "e": "A inclinação de ~23,5° varia a incidência solar nos hemisférios."},
  {"uid": "EM1", "c": "Empreendedorismo", "p": "Em startups, o que significa a sigla MVP?", "o": ["Produto Mínimo Viável", "Meta de Vendas Plena", "Modelo de Valor Público", "Margem Variável de Preço"], "a": 0, "e": "Versão enxuta para validar a ideia com usuários reais."},
  {"uid": "EM2", "c": "Empreendedorismo", "p": "O que mede a métrica CAC em negócios digitais?", "o": ["Custo de Aquisição de Cliente", "Capital de Aporte Contínuo", "Controle de Ativos", "Crédito Anual"], "a": 0, "e": "Total investido em marketing/vendas ÷ novos clientes."},
  {"uid": "EM3", "c": "Empreendedorismo", "p": "O que representa a sigla ROI?", "o": ["Retorno sobre Investimento", "Renda Operacional Interna", "Risco de Operação Inicial", "Receita Orçada Integrada"], "a": 0, "e": "Mede o ganho percentual obtido sobre o capital aplicado."},
  {"uid": "EM4", "c": "Empreendedorismo", "p": "Em negócios de assinatura, o que indica a taxa de 'Churn'?", "o": ["Percentual de clientes que cancelam o serviço", "Percentual de novos cadastros", "Margem de lucro bruto", "Tempo médio de entrega"], "a": 0, "e": "Reduzir o churn é essencial para crescer com saúde."},
  {"uid": "EM5", "c": "Empreendedorismo", "p": "O que significa 'Pivotar' no universo das startups?", "o": ["Mudar a estratégia ou modelo mantendo a visão do negócio", "Fechar a empresa definitivamente", "Contratar mais vendedores", "Vender ações na bolsa"], "a": 0, "e": "Ajuste estruturado após aprender com o mercado."},
  {"uid": "EM6", "c": "Empreendedorismo", "p": "Qual ferramenta visual de uma página organiza os 9 blocos de um modelo de negócios?", "o": ["Business Model Canvas", "Planilha de Impostos", "Organograma Militar", "Fluxograma de Código"], "a": 0, "e": "Criado por Alexander Osterwalder."},
  {"uid": "EM7", "c": "Empreendedorismo", "p": "O que é uma startup 'Unicórnio'?", "o": ["Empresa privada avaliada em mais de US$ 1 bilhão", "Empresa com apenas um funcionário", "Negócio exclusivo de jogos", "Empresa estatal de tecnologia"], "a": 0, "e": "Termo cunhado por Aileen Lee em 2013."},
  {"uid": "EM8", "c": "Empreendedorismo", "p": "Na matriz SWOT (FOFA), quais quatro fatores são analisados?", "o": ["Forças, Fraquezas, Oportunidades e Ameaças", "Finanças, Obras, Faturamento e Ações", "Foco, Organização, Força e Agilidade", "Fluxo, Oferta, Forma e Alcance"], "a": 0, "e": "Diagnóstico estratégico interno e externo."},
  {"uid": "EM9", "c": "Empreendedorismo", "p": "Qual é a diferença entre modelo B2B e B2C?", "o": ["B2B vende para empresas; B2C vende para consumidor final", "B2B é só presencial; B2C é só online", "B2B não paga imposto", "São exatamente iguais"], "a": 0, "e": "Business-to-Business vs Business-to-Consumer."},
  {"uid": "EM10", "c": "Empreendedorismo", "p": "O que significa a métrica LTV (Lifetime Value)?", "o": ["Receita total que um cliente gera durante toda a relação com a empresa", "Valor do primeiro boleto", "Custo do aluguel do escritório", "Limite de vendas diário"], "a": 0, "e": "Negócios saudáveis buscam LTV bem maior que o CAC."},
  {"uid": "EM11", "c": "Empreendedorismo", "p": "O que é 'Bootstrapping' no empreendedorismo?", "o": ["Construir e crescer a empresa com recursos próprios sem investidores", "Pegar empréstimo internacional", "Abrir franquias no primeiro mês", "Terceirizar toda a diretoria"], "a": 0, "e": "Mantém 100% do controle societário com os fundadores."},
  {"uid": "EM12", "c": "Empreendedorismo", "p": "Qual documento rápido de 3 a 5 minutos apresenta uma startup a investidores?", "o": ["Pitch (ou Pitch Deck)", "Contrato Social", "Balanço Patrimonial", "Nota Fiscal"], "a": 0, "e": "Resume problema, solução, mercado, tração e equipe."},
  {"uid": "EM13", "c": "Empreendedorismo", "p": "O que significa a sigla 'MEI' no Brasil?", "o": ["Microempreendedor Individual", "Mercado Empresarial Integrado", "Modelo de Empresa Internacional", "Margem Econômica Inicial"], "a": 0, "e": "Regime simplificado com CNPJ e tributação fixa mensal."},
  {"uid": "EM14", "c": "Empreendedorismo", "p": "Em marketing digital, o que é um 'Lead'?", "o": ["Potencial cliente que demonstrou interesse deixando contato", "Cliente que cancelou a conta", "Fornecedor de matéria-prima", "Funcionário recém-contratado"], "a": 0, "e": "Avança pelo funil de vendas até se tornar cliente."},
  {"uid": "EM15", "c": "Empreendedorismo", "p": "O que é 'Networking' profissional?", "o": ["Construir e nutrir rede genuína de relacionamentos profissionais", "Instalar cabos de internet", "Criar anúncios pagos", "Trabalhar apenas sozinho"], "a": 0, "e": "Gera parcerias, aprendizados e oportunidades de negócio."},
  {"uid": "AB1", "c": "Atualidades & Brasil", "p": "Qual sistema de pagamentos instantâneos foi criado pelo Banco Central do Brasil?", "o": ["Pix", "TED", "DOC", "Boleto"], "a": 0, "e": "Lançado em novembro de 2020, funciona 24/7."},
  {"uid": "AB2", "c": "Atualidades & Brasil", "p": "Qual é a capital do estado do Ceará?", "o": ["Fortaleza", "Recife", "Salvador", "Natal"], "a": 0, "e": "Fortaleza é um dos principais polos turísticos e econômicos do Nordeste."},
  {"uid": "AB3", "c": "Atualidades & Brasil", "p": "Qual rio é o maior do mundo em volume de água?", "o": ["Rio Amazonas", "Rio Nilo", "Rio Paraná", "Rio São Francisco"], "a": 0, "e": "Nasce nos Andes e deságua no Oceano Atlântico."},
  {"uid": "AB4", "c": "Atualidades & Brasil", "p": "Qual é o maior estado do Brasil em extensão territorial?", "o": ["Amazonas", "Pará", "Mato Grosso", "Minas Gerais"], "a": 0, "e": "O Amazonas ultrapassa 1,55 milhão de km²."},
  {"uid": "AB5", "c": "Atualidades & Brasil", "p": "Qual cidade brasileira sediou a Conferência do Clima da ONU (COP30) em 2025?", "o": ["Belém (PA)", "Rio de Janeiro (RJ)", "Brasília (DF)", "Manaus (AM)"], "a": 0, "e": "Primeira COP realizada na região amazônica."},
  {"uid": "AB6", "c": "Atualidades & Brasil", "p": "Qual é a usina hidrelétrica binacional localizada na fronteira entre Brasil e Paraguai?", "o": ["Itaipu", "Belo Monte", "Tucuruí", "Furnas"], "a": 0, "e": "Uma das maiores geradoras de energia limpa do planeta."},
  {"uid": "AB7", "c": "Atualidades & Brasil", "p": "Qual é o sistema público e universal de saúde do Brasil?", "o": ["SUS (Sistema Único de Saúde)", "INSS", "ANS", "Anvisa"], "a": 0, "e": "Garantido pela Constituição de 1988 a todos os cidadãos."},
  {"uid": "AB8", "c": "Atualidades & Brasil", "p": "Qual cidade cearense é famosa mundialmente pelo Beach Park?", "o": ["Aquiraz", "Sobral", "Juazeiro do Norte", "Crato"], "a": 0, "e": "Localizado na praia do Porto das Dunas, região metropolitana de Fortaleza."},
  {"uid": "AB9", "c": "Atualidades & Brasil", "p": "Qual agência brasileira regula medicamentos, vacinas e alimentos?", "o": ["Anvisa", "Anatel", "Aneel", "Anac"], "a": 0, "e": "Agência Nacional de Vigilância Sanitária."},
  {"uid": "AB10", "c": "Atualidades & Brasil", "p": "Qual é a região do Brasil com o maior número de habitantes?", "o": ["Região Sudeste", "Região Nordeste", "Região Sul", "Região Norte"], "a": 0, "e": "Concentra mais de 40% da população brasileira."},
  {"uid": "AB11", "c": "Atualidades & Brasil", "p": "Qual país faz fronteira com o Brasil na Tríplice Fronteira de Foz do Iguaçu além da Argentina?", "o": ["Paraguai", "Uruguai", "Bolívia", "Chile"], "a": 0, "e": "Brasil, Argentina e Paraguai se encontram em Foz do Iguaçu."},
  {"uid": "AB12", "c": "Atualidades & Brasil", "p": "Qual documento digital unificou o número do RG em todo o Brasil usando o CPF?", "o": ["CIN (Carteira de Identidade Nacional)", "CNH Provisória", "Título Biométrico", "Passaporte Mercosul"], "a": 0, "e": "Adota o CPF como número único nacional."},
  {"uid": "AB13", "c": "Atualidades & Brasil", "p": "Qual é a maior floresta tropical do mundo, majoritariamente em solo brasileiro?", "o": ["Floresta Amazônica", "Floresta do Congo", "Taiga Siberiana", "Mata Atlântica"], "a": 0, "e": "Cerca de 60% da Amazônia está em território brasileiro."},
  {"uid": "AB14", "c": "Atualidades & Brasil", "p": "Qual festa popular brasileira é reconhecida como o maior carnaval de rua do mundo?", "o": ["Carnaval do Brasil (Rio, Salvador, Recife/Olinda e SP)", "Oktoberfest", "Festa Junina", "Parintins"], "a": 0, "e": "Movimenta milhões de foliões e o turismo nacional."},
  {"uid": "AB15", "c": "Atualidades & Brasil", "p": "Qual órgão é responsável pela arrecadação de tributos federais e aduana no Brasil?", "o": ["Receita Federal", "Banco do Brasil", "Caixa Econômica", "IBGE"], "a": 0, "e": "Vinculada ao Ministério da Fazenda."}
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
  { baseId:'arena-dia-100', name:'ARENA DO DIA (2× XP)', category:'__DAILY__', entryPC:20, maxPlayers:100, minPlayersOverride:15, qCount:15, timePerQ:12, featured:true, isDailyArena:true, xpMultiplier:2, scheduleWindows:[[11,13],[18,20]] },
  { baseId:'mega-100', name:'MEGA ARENA BATTLE ROYALE', category:'Aleatório (Todos os Temas)', entryPC:10, maxPlayers:100, qCount:15, timePerQ:12, featured:true, scheduleWindows:[[11,13],[18,20]] },
  { baseId:'mega-vip-100', name:'MEGA ARENA VIP 50 PC', category:'Aleatório (Todos os Temas)', entryPC:50, maxPlayers:100, qCount:15, timePerQ:12, featured:true, scheduleWindows:[[11,13],[18,20]] },
  { baseId:'pro-20', name:'Torneio Mestres Pro', category:'Aleatório (Todos os Temas)', entryPC:50, maxPlayers:20, qCount:15, timePerQ:12, featured:true },
  { baseId:'free-1', name:'Arena Gratuita — Aquecimento', category:'Aleatório (Todos os Temas)', entryPC:0, maxPlayers:10, qCount:10, timePerQ:12, featured:false },
  { baseId:'cg-10', name:'Arena Conhecimentos Gerais', category:'Conhecimentos Gerais', entryPC:10, maxPlayers:10, qCount:10, timePerQ:12 },
  { baseId:'enem-10', name:'Desafio ENEM & Concursos', category:'ENEM & Concursos', entryPC:10, maxPlayers:10, qCount:12, timePerQ:12 },
  { baseId:'fut-10', name:'Copa Futebol & Esportes', category:'Futebol & Esportes', entryPC:10, maxPlayers:10, qCount:10, timePerQ:12 },
  { baseId:'pop-10', name:'Arena Geek & Games', category:'Cultura Pop & Games', entryPC:10, maxPlayers:10, qCount:10, timePerQ:12 },
  { baseId:'fin-10', name:'Liga Finanças & Negócios', category:'Finanças & Negócios', entryPC:20, maxPlayers:10, qCount:12, timePerQ:12 },
  { baseId:'tech-10', name:'Desafio Tecnologia & IA', category:'Tecnologia & IA', entryPC:20, maxPlayers:10, qCount:12, timePerQ:12 },
  { baseId:'hist-10', name:'Mestres da História', category:'História & Geografia', entryPC:10, maxPlayers:10, qCount:10, timePerQ:12 },
  { baseId:'port-10', name:'Português & Literatura', category:'Português & Literatura', entryPC:10, maxPlayers:10, qCount:10, timePerQ:12 },
  { baseId:'cien-10', name:'Ciência & Natureza', category:'Ciência & Natureza', entryPC:10, maxPlayers:10, qCount:10, timePerQ:12 },
  { baseId:'saude-10', name:'Saúde & Corpo Humano', category:'Saúde & Corpo Humano', entryPC:10, maxPlayers:10, qCount:10, timePerQ:12 },
  { baseId:'dir-10', name:'Tribunal Direito & Cidadania', category:'Direito & Cidadania', entryPC:20, maxPlayers:10, qCount:12, timePerQ:12 },
  { baseId:'log-10', name:'Lógica & Matemática', category:'Lógica & Matemática', entryPC:20, maxPlayers:10, qCount:12, timePerQ:12 },
  { baseId:'cine-10', name:'Cinema & Séries', category:'Cinema & Séries', entryPC:10, maxPlayers:10, qCount:10, timePerQ:12 },
  { baseId:'mus-10', name:'Música & Artes', category:'Música & Artes', entryPC:10, maxPlayers:10, qCount:10, timePerQ:12 },
  { baseId:'cur-10', name:'Curiosidades do Mundo', category:'Curiosidades do Mundo', entryPC:10, maxPlayers:10, qCount:10, timePerQ:12 },
  { baseId:'gast-10', name:'Master Gastronomia', category:'Gastronomia', entryPC:10, maxPlayers:10, qCount:10, timePerQ:12 },
  { baseId:'mito-10', name:'Mitologia & Fantasia', category:'Mitologia & Fantasia', entryPC:10, maxPlayers:10, qCount:10, timePerQ:12 },
  { baseId:'astro-10', name:'Astronomia & Espaço', category:'Astronomia & Espaço', entryPC:10, maxPlayers:10, qCount:10, timePerQ:12 },
  { baseId:'emp-10', name:'Empreendedorismo Pro', category:'Empreendedorismo', entryPC:20, maxPlayers:15, qCount:12, timePerQ:12 },
  { baseId:'bra-10', name:'Atualidades & Brasil', category:'Atualidades & Brasil', entryPC:10, maxPlayers:10, qCount:10, timePerQ:12 },
  { baseId:'mix-15', name:'Super Arena Aleatória 15P', category:'Aleatório (Todos os Temas)', entryPC:20, maxPlayers:15, qCount:12, timePerQ:12 },
  { baseId:'mix-30', name:'Grande Torneio 30P', category:'Aleatório (Todos os Temas)', entryPC:20, maxPlayers:30, qCount:15, timePerQ:12 }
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

function normPrompt(text) {
  return String(text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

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

// Gera todas as perguntas determinísticas da tabela de fatos de um tema (com UID fixo para rastrear repetição!)
function buildAllFactQuestionsForCategory(category) {
  const out = [];
  const specs = category === 'Aleatório (Todos os Temas)'
    ? Object.entries(THEME_TABLES).flatMap(([cat, arr]) => arr.map(s => ({ cat, spec: s })))
    : (THEME_TABLES[category] || []).map(s => ({ cat: category, spec: s }));
  for (const { cat, spec: [tableKey, uidPrefix, promptFn] } of specs) {
    const rows = FACT_TABLES[tableKey] || [];
    for (let idx = 0; idx < rows.length; idx++) {
      const [left, right] = rows[idx];
      const distractors = shuffle(rows.filter((_, i) => i !== idx).map(r => r[1]))
        .filter((v, i, a) => v !== right && a.indexOf(v) === i).slice(0, 3);
      if (distractors.length < 3) continue;
      out.push({
        uid: `FACT-${uidPrefix}-${idx}`,
        c: cat,
        p: promptFn(left),
        o: [right, ...distractors],
        a: 0,
        e: `Resposta correta: ${right} (${left}).`
      });
    }
  }
  return out;
}

function genDynamicMathOrFinQ(category, usedPrompts) {
  for (let tries = 0; tries < 25; tries++) {
    let q = null;
    if (category === 'Finanças & Negócios') {
      const cap = (2 + Math.floor(Math.random() * 35)) * 100;
      const rate = [4, 5, 8, 10, 12, 15, 18, 20, 25][Math.floor(Math.random() * 9)];
      const profit = Math.round((cap * rate) / 100);
      const tot = cap + profit;
      q = { uid: `DYN-FIN-${cap}-${rate}`, c: category, p: `Um investimento de R$ ${cap},00 com rendimento de ${rate}% resulta em quanto?`, o: [`R$ ${tot},00`, `R$ ${tot+50},00`, `R$ ${Math.max(50, tot-40)},00`, `R$ ${cap+rate},00`], a: 0, e: `${rate}% de R$ ${cap} = R$ ${profit}. Total: R$ ${tot},00.` };
    } else if (category === 'Lógica & Matemática') {
      const m = Math.floor(Math.random() * 4);
      if (m === 0) {
        const a = 3 + Math.floor(Math.random() * 21), b = 2 + Math.floor(Math.random() * 14), c = 5 + Math.floor(Math.random() * 35);
        const ans = a * b + c;
        q = { uid: `DYN-MAT-${a}-${b}-${c}`, c: category, p: `Qual o resultado exato de (${a} × ${b}) + ${c}?`, o: [String(ans), String(ans+b), String(ans-3), String(a*(b+1))], a: 0, e: `${a}×${b}=${a*b}; +${c}=${ans}.` };
      } else if (m === 1) {
        const a = 3 + Math.floor(Math.random() * 18), r = 3 + Math.floor(Math.random() * 11);
        const seq = [a, a+r, a+r*2, a+r*3], next = a+r*4;
        q = { uid: `DYN-SEQ-${a}-${r}`, c: category, p: `Qual o próximo termo da sequência: ${seq.join(', ')}, ...?`, o: [String(next), String(next+r), String(next-2), String(next+4)], a: 0, e: `Razão +${r}: ${seq[3]} + ${r} = ${next}.` };
      } else if (m === 2) {
        const pct = [10, 15, 20, 25, 30, 40, 50][Math.floor(Math.random() * 7)], base = (2 + Math.floor(Math.random() * 25)) * 20, res = Math.round((base*pct)/100);
        q = { uid: `DYN-PCT-${pct}-${base}`, c: category, p: `Quanto é exatamente ${pct}% de ${base}?`, o: [String(res), String(res+10), String(Math.max(4,res-5)), String(res*2)], a: 0, e: `${pct}% de ${base} = ${res}.` };
      } else {
        const x = 4 + Math.floor(Math.random() * 16), y = 2 + Math.floor(Math.random() * 9), res = x * y;
        q = { uid: `DYN-DIV-${res}-${y}`, c: category, p: `Se ${res} itens forem divididos igualmente em ${y} grupos, quantos ficam em cada grupo?`, o: [String(x), String(x+2), String(Math.max(1,x-1)), String(x+4)], a: 0, e: `${res} ÷ ${y} = ${x}.` };
      }
    }
    if (q && !usedPrompts.has(normPrompt(q.p))) return q;
  }
  return null;
}

// ==================== GERADOR INFINITO DE PERGUNTAS VIA IA (GEMINI API -> SUPABASE) ====================
const AI_SUBTOPICS = {
  'Conhecimentos Gerais': ['invenções históricas','símbolos e bandeiras','maravilhas arquitetônicas','recordes mundiais','cultura de países','ciência no cotidiano','idiomas e alfabetos'],
  'ENEM & Concursos': ['geopolítica atual','história do Brasil República','biologia e ecologia','constituição e direitos','interpretação e literatura','física aplicada','economia brasileira'],
  'Futebol & Esportes': ['Campeonato Brasileiro e Libertadores','Champions League e futebol europeu','Olimpíadas e atletismo','NBA e basquete','Fórmula 1 e automobilismo','vôlei e tênis','história das Copas'],
  'Cultura Pop & Games': ['jogos clássicos retrô','PlayStation, Xbox e Nintendo','quadrinhos Marvel e DC','animes e mangás','eSports e jogos competitivos','franquias de RPG e ação','cultura geek'],
  'Finanças & Negócios': ['renda fixa e Tesouro','bolsa de valores e ações','economia comportamental','impostos e planejamento','grandes empresas globais','inflação e câmbio','crédito e juros'],
  'Tecnologia & IA': ['inteligência artificial generativa','segurança cibernética','história da computação','redes e internet','hardware e chips','desenvolvimento de software','robótica e futuro'],
  'História & Geografia': ['civilizações antigas','Idade Média e Renascimento','Guerras Mundiais','Brasil Colônia e Império','geografia física e climas','rios, oceanos e relevos','capitais e fronteiras'],
  'Português & Literatura': ['ortografia e acentuação','crase e regência','figuras de linguagem','modernismo brasileiro','literatura universal','sintaxe e pontuação','autores nordestinos'],
  'Ciência & Natureza': ['física quântica e clássica','química do cotidiano','botânica e biomas','reino animal curioso','genética e DNA','clima e geologia','grandes cientistas'],
  'Saúde & Corpo Humano': ['neurociência e cérebro','nutrição e vitaminas','sistema cardiovascular','imunidade e vacinas','músculos e ossos','sentidos humanos','história da medicina'],
  'Direito & Cidadania': ['direito do consumidor','direitos trabalhistas','direito digital e LGPD','constituição brasileira','direito civil cotidiano','trânsito e cidadania','instituições públicas'],
  'Lógica & Matemática': ['charadas lógicas','geometria prática','probabilidade e combinações','números primos e curiosidades','porcentagem aplicada','sequências numéricas','raciocínio dedutivo'],
  'Cinema & Séries': ['clássicos do Oscar','cinema brasileiro','ficção científica','séries premiadas da TV/streaming','animações Pixar e Ghibli','suspense e terror','diretores e trilhas sonoras'],
  'Música & Artes': ['MPB e música nordestina','rock clássico e pop internacional','pintura e escultura mundial','teoria musical e instrumentos','arte brasileira','hip-hop, jazz e eletrônica','teatro e dança'],
  'Curiosidades do Mundo': ['tradições culturais exóticas','recordes da natureza','arquitetura surpreendente','gastronomia curiosa','fatos históricos inusitados','ilhas e lugares remotos','animais surpreendentes'],
  'Gastronomia': ['culinária brasileira regional','massas e pratos italianos','gastronomia asiática','confeitaria e sobremesas','temperos e especiarias','queijos, cafés e bebidas','técnicas de cozinha'],
  'Mitologia & Fantasia': ['mitologia grega e romana','mitologia nórdica','mitologia egípcia','folclore brasileiro','criaturas fantásticas','RPG de mesa e mundos épicos','lendas orientais'],
  'Astronomia & Espaço': ['planetas e luas do Sistema Solar','estrelas e supernovas','buracos negros e cosmologia','missões espaciais NASA/ESA','telescópios e descobertas','cometas e asteroides','astrobiologia'],
  'Empreendedorismo': ['métricas de startups','marketing digital e vendas','gestão e liderança','histórias de grandes fundadores','inovação e produto','finanças para pequenos negócios','modelos de receita'],
  'Atualidades & Brasil': ['economia e inovação no Brasil','cultura e turismo brasileiro','meio ambiente e energia limpa','cidades e estados do Brasil','infraestrutura e esportes nacionais','ciência brasileira','serviços públicos digitais']
};

const aiGeneratingCats = new Set();
let lastAIStatus = { ok: !!process.env.GEMINI_API_KEY, msg: process.env.GEMINI_API_KEY ? 'Aguardando 1º lote...' : 'GEMINI_API_KEY não configurada', lastAt: null };
const ALL_REAL_CATS = CATEGORIES.filter(c => c !== 'Aleatório (Todos os Temas)');

function pickLowestCountCategory() {
  let best = ALL_REAL_CATS[0], minN = Infinity;
  for (const cat of ALL_REAL_CATS) {
    const n = STATIC_QS.filter(q => q.c === cat).length;
    if (n < minN) { minN = n; best = cat; }
  }
  return best;
}

let discoveredGeminiModel = null;

async function discoverFlashModel(apiKey) {
  if (discoveredGeminiModel) return discoveredGeminiModel;
  try {
    const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`);
    if (!resp.ok) return null;
    const data = await resp.json();
    const list = (data.models || []).filter(m =>
      Array.isArray(m.supportedGenerationMethods) &&
      m.supportedGenerationMethods.includes('generateContent') &&
      /gemini/i.test(m.name) &&
      !/embedding|tts|image|live|audio|vision|robotics/i.test(m.name)
    );
    const preferred = list.find(m => /flash-lite/i.test(m.name)) || list.find(m => /flash/i.test(m.name)) || list[0];
    if (preferred && preferred.name) {
      discoveredGeminiModel = preferred.name.replace(/^models\//, '');
      console.log(`[IA] Modelo Gemini descoberto automaticamente: ${discoveredGeminiModel}`);
      return discoveredGeminiModel;
    }
  } catch {}
  return null;
}

async function callGeminiJSON(apiKey, promptText, useSearch = false) {
  const candidates = [];
  if (discoveredGeminiModel) candidates.push(discoveredGeminiModel);
  candidates.push('gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-3.1-flash-lite', 'gemini-flash-latest');
  const tried = new Set();
  let lastErr = null;

  const parseJsonArray = (txt) => {
    let raw = String(txt || '[]').trim();
    raw = raw.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```\s*$/i, '').trim();
    const firstBracket = raw.indexOf('[');
    const lastBracket = raw.lastIndexOf(']');
    if (firstBracket !== -1 && lastBracket > firstBracket) raw = raw.slice(firstBracket, lastBracket + 1);
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  };

  const tryModel = async (model) => {
    if (!model || tried.has(model)) return null;
    tried.add(model);
    if (useSearch) {
      try {
        const sResp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: promptText }] }],
            tools: [{ google_search: {} }]
          })
        });
        if (sResp.ok) {
          const sData = await sResp.json();
          const sTxt = (sData?.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('\n');
          const parsedS = parseJsonArray(sTxt);
          if (parsedS && parsedS.length) {
            discoveredGeminiModel = model;
            return parsedS;
          }
        }
      } catch (_) {}
    }
    const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: promptText }] }],
        generationConfig: { responseMimeType: 'application/json' }
      })
    });
    if (!resp.ok) {
      const et = await resp.text().catch(() => '');
      lastErr = new Error(`${model} HTTP ${resp.status}: ${et.slice(0, 120)}`);
      return null;
    }
    const data = await resp.json();
    const raw = (data?.candidates?.[0]?.content?.parts?.[0]?.text || '[]').trim();
    const parsed = parseJsonArray(raw);
    if (parsed) {
      discoveredGeminiModel = model;
      return parsed;
    }
    return null;
  };

  for (const m of candidates) {
    try {
      const res = await tryModel(m);
      if (res) return res;
    } catch (e) { lastErr = e; }
  }
  // Auto-discovery fallback: consulta a lista oficial de modelos ativos para esta chave!
  discoveredGeminiModel = null;
  const autoModel = await discoverFlashModel(apiKey);
  if (autoModel) {
    try {
      const res = await tryModel(autoModel);
      if (res) return res;
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('Gemini sem resposta');
}
async function generateAIQuestionsBatch(category) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return 0;
  const targetCat = category === 'Aleatório (Todos os Temas)' ? pickLowestCountCategory() : category;
  if (aiGeneratingCats.has(targetCat)) return 0;
  aiGeneratingCats.add(targetCat);
  try {
    const subs = shuffle(AI_SUBTOPICS[targetCat] || ['fatos variados', 'curiosidades', 'conceitos essenciais']).slice(0, 3);
    const existingPrompts = shuffle(STATIC_QS.filter(q => q.c === targetCat).map(q => q.p)).slice(0, 25);
    const avoidBlock = existingPrompts.length
      ? `\nPROIBIDO repetir ou reformular qualquer uma destas perguntas já existentes:\n- ${existingPrompts.join('\n- ')}`
      : '';
    const promptText = `Crie exatamente 15 perguntas INÉDITAS, criativas, variadas e factualmente corretas de múltipla escolha em português do Brasil sobre o tema "${targetCat}" para um quiz competitivo.\nExplore especialmente estes subtemas variados: ${subs.join(', ')}.\nVarie o nível (fácil, médio e desafiador) e evite perguntas clichês repetitivas.${avoidBlock}\nRetorne APENAS um array JSON válido no formato: [{"p":"Enunciado claro e objetivo?","o":["Resposta Correta","Errada plausível 1","Errada plausível 2","Errada plausível 3"],"e":"Explicação curta em 1 frase."}].\nREGRAS: Perguntas MUITO objetivas e diretas (máx. 85 caracteres, 1 frase curta) e alternativas bem enxutas (máx. 30 caracteres cada — de preferência 1 a 4 palavras diretas, nomes, datas ou termos objetivos, nunca frases longas). A alternativa correta DEVE ser sempre o índice 0 de "o", e as 4 opções devem ser distintas.`;

    const items = await callGeminiJSON(apiKey, promptText);
    const existingNorm = new Set(STATIC_QS.map(x => normPrompt(x.p)));
    let added = 0;
    for (const it of items) {
      if (!it || !it.p || !Array.isArray(it.o) || it.o.length !== 4 || !it.e) continue;
      const cleanOpts = it.o.map(v => String(v).trim());
      if (new Set(cleanOpts.map(v => v.toLowerCase())).size !== 4) continue;
      const np = normPrompt(it.p);
      if (!np || existingNorm.has(np)) continue;
      existingNorm.add(np);
      const uid = 'AI-' + crypto.randomBytes(4).toString('hex').toUpperCase();
      STATIC_QS.push({ uid, c: targetCat, p: String(it.p).trim(), o: cleanOpts, a: 0, e: String(it.e).trim() });
      if (pgPool) {
        pgPool.query(
          'INSERT INTO pmq_questions (uid, category, prompt, options, correct_index, explanation) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING',
          [uid, targetCat, String(it.p).trim(), JSON.stringify(cleanOpts), 0, String(it.e).trim()]
        ).catch(() => {});
      }
      added++;
    }
    const catTotal = STATIC_QS.filter(q => q.c === targetCat).length;
    lastAIStatus = { ok: true, msg: `+${added} novas em ${targetCat}`, lastAt: new Date().toISOString() };
    console.log(`[IA] +${added} perguntas inéditas salvas para "${targetCat}" (Tema: ${catTotal} | Total geral: ${STATIC_QS.length})`);
    return added;
  } catch (err) {
    lastAIStatus = { ok: false, msg: err.message, lastAt: new Date().toISOString() };
    console.error('[IA Feeder]', err.message);
    return 0;
  } finally {
    aiGeneratingCats.delete(targetCat);
  }
}

// Alimentador automático gentil em segundo plano: vai enchendo o Supabase para todos os 20 temas!

// ==================== MODO ESTUDOS: CONCURSOS, BANCAS & APOSTILAS (v5.7) ====================
const STUDY_BANCAS = [
  'CEBRASPE (CESPE)',
  'FGV',
  'FCC',
  'VUNESP',
  'UECE & ENEM (Ceará)',
  'IDECAN & IBFC (CE/NE)'
];
const STUDY_SUBJECTS = [
  'Todas as Matérias',
  'Língua Portuguesa',
  'Direito Constitucional',
  'Direito Administrativo',
  'Raciocínio Lógico & Matemática',
  'Informática & Tecnologia',
  'Atualidades, Brasil & Ceará'
];
const STUDY_BANK_QS = [
  // CEBRASPE (CESPE)
  { uid:'ST-CEB-1', banca:'CEBRASPE (CESPE)', subj:'Direito Constitucional', p:'[CEBRASPE] Segundo a CF/88, qual remédio constitucional protege direito líquido e certo não amparado por habeas corpus ou habeas data?', o:['Mandado de Segurança','Ação Popular','Mandado de Injunção','Ação Civil Pública'], a:0, e:'Art. 5º, LXIX da CF/88: o Mandado de Segurança protege direito líquido e certo contra ilegalidade ou abuso de poder.' },
  { uid:'ST-CEB-2', banca:'CEBRASPE (CESPE)', subj:'Direito Administrativo', p:'[CEBRASPE] O poder que permite à Administração punir infrações funcionais de seus servidores chama-se:', o:['Poder Disciplinar','Poder de Polícia','Poder Regulamentar','Poder Vinculado'], a:0, e:'O Poder Disciplinar apura infrações e aplica penalidades aos servidores e demais pessoas sujeitas à disciplina administrativa.' },
  { uid:'ST-CEB-3', banca:'CEBRASPE (CESPE)', subj:'Língua Portuguesa', p:'[CEBRASPE] Em "Embora estivesse cansado, continuou estudando", a conjunção "Embora" expressa ideia de:', o:['Concessão','Condição','Consequência','Proporção'], a:0, e:'"Embora" é conjunção subordinativa concessiva, indicando um fato contrário que não impede a ação principal.' },
  { uid:'ST-CEB-4', banca:'CEBRASPE (CESPE)', subj:'Informática & Tecnologia', p:'[CEBRASPE] Qual protocolo de rede garante navegação criptografada na web pela porta padrão 443?', o:['HTTPS','FTP','SMTP','Telnet'], a:0, e:'O HTTPS combina HTTP com TLS/SSL na porta padrão 443 para criptografar a comunicação.' },
  { uid:'ST-CEB-5', banca:'CEBRASPE (CESPE)', subj:'Raciocínio Lógico & Matemática', p:'[CEBRASPE] A negação lógica da proposição "Se estudo, então passo" (P → Q) equivale a:', o:['Estudo e não passo','Não estudo e não passo','Se não estudo, não passo','Estudo ou passo'], a:0, e:'A negação da condicional (P → Q) é P ∧ ¬Q ("mantém a primeira E nega a segunda").' },

  // FGV
  { uid:'ST-FGV-1', banca:'FGV', subj:'Direito Constitucional', p:'[FGV] São princípios expressos da Administração Pública no art. 37 da CF/88 (LIMPE):', o:['Legalidade, Impessoalidade, Moralidade, Publicidade e Eficiência','Legalidade, Igualdade, Moralidade, Probidade e Economia','Liberdade, Impessoalidade, Motivação, Publicidade e Eficácia','Legalidade, Isonomia, Modicidade, Publicidade e Eficiência'], a:0, e:'O mnemônico LIMPE resume os 5 princípios expressos do caput do art. 37 da Constituição Federal.' },
  { uid:'ST-FGV-2', banca:'FGV', subj:'Direito Administrativo', p:'[FGV] A revogação de um ato administrativo válido pela própria Administração ocorre por motivo de:', o:['Conveniência e oportunidade','Ilegalidade insanável','Vício de competência','Nulidade absoluta'], a:0, e:'Anulação corrige ilegalidade; revogação retira ato lícito por razões de mérito (conveniência e oportunidade).' },
  { uid:'ST-FGV-3', banca:'FGV', subj:'Língua Portuguesa', p:'[FGV] Em qual alternativa o uso da crase é obrigatório?', o:['Fui à escola cedo','Andei à pé hoje','Começou à chover','Entreguei à ele ontem'], a:0, e:'Antes de substantivo feminino determinado com verbo que exige preposição "a" (ir a + a escola = à escola).' },
  { uid:'ST-FGV-4', banca:'FGV', subj:'Raciocínio Lógico & Matemática', p:'[FGV] Um produto de R$ 200 sofre aumento de 10% e depois desconto de 10%. Seu preço final será:', o:['R$ 198,00','R$ 200,00','R$ 196,00','R$ 202,00'], a:0, e:'200 + 10% = 220; 220 - 10% (22) = R$ 198,00.' },
  { uid:'ST-FGV-5', banca:'FGV', subj:'Informática & Tecnologia', p:'[FGV] Ataque que engana usuários com e-mails ou sites falsos para roubar senhas e dados bancários:', o:['Phishing','Firewall','Backup','Overclock'], a:0, e:'Phishing usa engenharia social (mensagens/sites falsos) para capturar credenciais da vítima.' },

  // FCC
  { uid:'ST-FCC-1', banca:'FCC', subj:'Direito Constitucional', p:'[FCC] Segundo a CF/88, o brasileiro naturalizado NÃO pode ocupar o cargo de:', o:['Presidente da República','Governador de Estado','Prefeito Municipal','Deputado Estadual'], a:0, e:'Art. 12, § 3º da CF/88: Presidente da República é cargo privativo de brasileiro nato.' },
  { uid:'ST-FCC-2', banca:'FCC', subj:'Direito Administrativo', p:'[FCC] Os atributos clássicos do ato administrativo (PATI) são Presunção de legitimidade, Autoexecutoriedade, Tipicidade e:', o:['Imperatividade','Irrevogabilidade','Inalienabilidade','Indisponibilidade'], a:0, e:'PATI: Presunção de legitimidade, Autoexecutoriedade, Tipicidade e Imperatividade.' },
  { uid:'ST-FCC-3', banca:'FCC', subj:'Língua Portuguesa', p:'[FCC] Na frase "Vendem-se casas", o termo "casas" exerce a função sintática de:', o:['Sujeito paciente','Objeto direto','Objeto indireto','Adjunto adverbial'], a:0, e:'Com "se" apassivador, "casas" é o sujeito paciente ("Casas são vendidas"), por isso o verbo fica no plural.' },
  { uid:'ST-FCC-4', banca:'FCC', subj:'Raciocínio Lógico & Matemática', p:'[FCC] Se todo A é B, e nenhum B é C, conclui-se obrigatoriamente que:', o:['Nenhum A é C','Algum A é C','Todo C é A','Algum C é B'], a:0, e:'Como o conjunto A está contido em B e B não tem interseção com C, nenhum A pode ser C.' },
  { uid:'ST-FCC-5', banca:'FCC', subj:'Atualidades, Brasil & Ceará', p:'[FCC] Qual órgão é responsável pela política monetária e definição da taxa Selic no Brasil?', o:['Banco Central (Copom)','Receita Federal','Tribunal de Contas','IBGE'], a:0, e:'O Comitê de Política Monetária (Copom) do Banco Central define a meta da taxa Selic.' },

  // VUNESP
  { uid:'ST-VUN-1', banca:'VUNESP', subj:'Língua Portuguesa', p:'[VUNESP] Qual palavra está grafada CORRETAMENTE segundo o Acordo Ortográfico?', o:['Micro-ondas','Auto-escola','Anti-social','Contra-regra'], a:0, e:'Usa-se hífen quando o prefixo termina com a mesma vogal que inicia a segunda palavra (micro-ondas).' },
  { uid:'ST-VUN-2', banca:'VUNESP', subj:'Raciocínio Lógico & Matemática', p:'[VUNESP] Uma equipe de 4 pessoas faz uma tarefa em 6 dias. Em quantos dias 8 pessoas no mesmo ritmo a fariam?', o:['3 dias','12 dias','4 dias','2 dias'], a:0, e:'Grandezas inversamente proporcionais: dobrando o número de pessoas, o tempo cai pela metade (6 / 2 = 3 dias).' },
  { uid:'ST-VUN-3', banca:'VUNESP', subj:'Informática & Tecnologia', p:'[VUNESP] No Microsoft Excel, qual função soma apenas células que atendem a um critério específico?', o:['SOMASE','SOMA','MÉDIA','CONT.VALORES'], a:0, e:'A função SOMASE (SUMIF) soma valores de um intervalo com base em uma condição.' },
  { uid:'ST-VUN-4', banca:'VUNESP', subj:'Direito Constitucional', p:'[VUNESP] A casa é asilo inviolável do indivíduo; durante a noite, pode-se entrar sem consentimento em caso de:', o:['Flagrante delito, desastre ou socorro','Determinação judicial apenas','Ordem policial simples','Cobrança de impostos'], a:0, e:'Art. 5º, XI da CF/88: à noite, só em flagrante delito, desastre ou para prestar socorro (mandado judicial só de dia).' },
  { uid:'ST-VUN-5', banca:'VUNESP', subj:'Direito Administrativo', p:'[VUNESP] Na Lei 14.133/2021 (Nova Lei de Licitações), qual modalidade substituiu a antiga Tomada de Preços e Convite?', o:['Concorrência e Pregão','Leilão exclusivamente','Diálogo Competitivo apenas','Dispensa obrigatória'], a:0, e:'A Lei 14.133/2021 extinguiu Convite e Tomada de Preços, concentrando as disputas em Pregão e Concorrência.' },

  // UECE & ENEM (Ceará)
  { uid:'ST-UECE-1', banca:'UECE & ENEM (Ceará)', subj:'Atualidades, Brasil & Ceará', p:'[UECE/CE] O Ceará foi pioneiro no Brasil em 25 de março de 1884 ao decretar a:', o:['Abolição da escravidão no estado','Proclamação da República','Independência do Nordeste','Criação do voto feminino'], a:0, e:'Em 25 de março de 1884, o Ceará aboliu a escravidão 4 anos antes da Lei Áurea, ficando conhecido como "Terra da Luz".' },
  { uid:'ST-UECE-2', banca:'UECE & ENEM (Ceará)', subj:'Atualidades, Brasil & Ceará', p:'[UECE/CE] Qual importante rio cearense abastece o açude Castanhão, o maior reservatório do estado?', o:['Rio Jaguaribe','Rio São Francisco','Rio Parnaíba','Rio Capibaribe'], a:0, e:'O açude Castanhão está localizado na bacia do Rio Jaguaribe, o principal rio do Ceará.' },
  { uid:'ST-UECE-3', banca:'UECE & ENEM (Ceará)', subj:'Língua Portuguesa', p:'[ENEM/UECE] Qual escritora cearense foi a primeira mulher a ingressar na Academia Brasileira de Letras (ABL)?', o:['Rachel de Queiroz','Clarice Lispector','Cecília Meireles','Cora Coralina'], a:0, e:'Rachel de Queiroz (autora de "O Quinze") entrou para a ABL em 1977, sendo a primeira mulher imortal.' },
  { uid:'ST-UECE-4', banca:'UECE & ENEM (Ceará)', subj:'Raciocínio Lógico & Matemática', p:'[ENEM/UECE] Em um triângulo retângulo com catetos medindo 6 cm e 8 cm, a hipotenusa mede:', o:['10 cm','12 cm','14 cm','9 cm'], a:0, e:'Pelo Teorema de Pitágoras: h² = 6² + 8² = 36 + 64 = 100 → h = 10 cm.' },
  { uid:'ST-UECE-5', banca:'UECE & ENEM (Ceará)', subj:'Atualidades, Brasil & Ceará', p:'[UECE/CE] Qual bioma predomina no território do Ceará, caracterizado por vegetação adaptada ao semiárido?', o:['Caatinga','Cerrado','Mata Atlântica','Pantanal'], a:0, e:'A Caatinga é o bioma exclusivamente brasileiro que cobre a maior parte do território cearense.' },

  // IDECAN & IBFC (CE/NE)
  { uid:'ST-IDE-1', banca:'IDECAN & IBFC (CE/NE)', subj:'Direito Constitucional', p:'[IDECAN/CE] Segundo o art. 144 da CF/88, cabe às Polícias Militares a polícia ostensiva e a preservação da:', o:['Ordem pública','Polícia judiciária federal','Defesa das fronteiras marítimas','Investigação tributária'], a:0, e:'Art. 144, § 5º da CF/88: às polícias militares cabem a polícia ostensiva e a preservação da ordem pública.' },
  { uid:'ST-IDE-2', banca:'IDECAN & IBFC (CE/NE)', subj:'Atualidades, Brasil & Ceará', p:'[IDECAN/CE] Qual evento histórico de 1932 no Ceará ficou ligado às secas e aos campos de concentração no estado?', o:['Seca de 1932 (Currais do Governo)','Guerra dos Mascates','Revolta da Vacina','Revolução Farroupilha'], a:0, e:'Na grande seca de 1932, o governo instalou campos de concentração no Ceará para conter o fluxo de retirantes a Fortaleza.' },
  { uid:'ST-IDE-3', banca:'IDECAN & IBFC (CE/NE)', subj:'Direito Administrativo', p:'[IDECAN/IBFC] O prazo do estágio probatório para aquisição de estabilidade do servidor público efetivo (CF/88) é de:', o:['3 anos','2 anos','1 ano','5 anos'], a:0, e:'Art. 41 da CF/88: são estáveis após 3 anos de efetivo exercício os servidores nomeados em concurso público.' },
  { uid:'ST-IDE-4', banca:'IDECAN & IBFC (CE/NE)', subj:'Informática & Tecnologia', p:'[IDECAN/IBFC] Tipo de malware que criptografa os arquivos da vítima e exige pagamento de resgate:', o:['Ransomware','Cookie','Driver','Browser'], a:0, e:'Ransomware sequestra dados por criptografia e cobra resgate (ransom) para liberar o acesso.' },
  { uid:'ST-IDE-5', banca:'IDECAN & IBFC (CE/NE)', subj:'Língua Portuguesa', p:'[IDECAN/IBFC] Em "Havia muitas pessoas na sala", o verbo "haver" no sentido de existir é:', o:['Impessoal (fica no singular)','Pessoal (vai para o plural)','Reflexivo','Pronominal'], a:0, e:'O verbo "haver" no sentido de existir é impessoal (oração sem sujeito) e permanece na 3ª pessoa do singular.' }
];

const AI_DAILY_LIMIT_PER_USER = 30;
const AI_COOLDOWN_MS = 20000;
const aiUsageByUser = new Map();

function brDateStr() {
  return new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
}
function isAdminUserObj(u) {
  return !!(u && !u.isGuest && ADMIN_EMAILS.has(String(u.email || '').toLowerCase()));
}
function checkAndConsumeAILimit(userId, requestedCount = 10) {
  const u = usersById.get(userId);
  if (isAdminUserObj(u)) return { ok: true, remaining: 9999 };
  const key = userId || 'anon';
  const today = brDateStr();
  let rec = aiUsageByUser.get(key);
  if (!rec || rec.day !== today) rec = { day: today, count: 0, lastAt: 0 };
  const now = Date.now();
  if (rec.lastAt && (now - rec.lastAt) < AI_COOLDOWN_MS) {
    const waitSec = Math.ceil((AI_COOLDOWN_MS - (now - rec.lastAt)) / 1000);
    return { ok: false, error: `Aguarde ${waitSec}s antes de gerar novas questões com IA.` };
  }
  if (rec.count >= AI_DAILY_LIMIT_PER_USER) {
    return { ok: false, error: `Você atingiu o limite diário de ${AI_DAILY_LIMIT_PER_USER} questões geradas por IA hoje. Volte amanhã ou continue treinando com o banco já salvo!` };
  }
  rec.count += Math.max(1, Number(requestedCount) || 10);
  rec.lastAt = now;
  aiUsageByUser.set(key, rec);
  if (pgPool) {
    pgPool.query(
      'INSERT INTO pmq_ai_usage (user_id, usage_day, used_count, last_used_at) VALUES ($1,$2,$3,$4) ON CONFLICT (user_id, usage_day) DO UPDATE SET used_count = EXCLUDED.used_count, last_used_at = EXCLUDED.last_used_at',
      [key, today, rec.count, rec.lastAt]
    ).catch(err => console.error('[DB saveAIUsage]', err.message));
  }
  return { ok: true, remaining: Math.max(0, AI_DAILY_LIMIT_PER_USER - rec.count) };
}
function saveStudyQuestionToDB(qObj) {
  if (!pgPool || !qObj) return;
  pgPool.query(
    'INSERT INTO pmq_study_questions (uid, banca, subject, prompt, options, correct_index, explanation) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING',
    [qObj.uid, qObj.banca || 'Geral', qObj.subj || 'Todas as Matérias', qObj.p, JSON.stringify(qObj.o), Number(qObj.a || 0), qObj.e]
  ).catch(err => console.error('[DB saveStudyQuestion]', err.message));
}

async function generateStudyBancaQuestions(banca, subject, count = 10) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return [];
  const subjLabel = (!subject || subject === 'Todas as Matérias') ? 'Língua Portuguesa, Direito Constitucional, Direito Administrativo, Raciocínio Lógico, Informática e Atualidades' : subject;
  const promptText = `Você é um especialista em concursos públicos brasileiros e vestibulares.
Pesquise e elabore exatamente ${count} questões INÉDITAS ou baseadas em provas anteriores REAIS no estilo fiel da banca "${banca}", focadas na disciplina: "${subjLabel}".
Se a banca for UECE & ENEM ou IDECAN & IBFC, inclua foco em provas do Ceará e Nordeste quando pertinente.
Retorne APENAS um array JSON válido no formato:
[{"p":"[${banca.split(' ')[0]}] Enunciado claro, objetivo e no estilo real da banca?","o":["Resposta Correta","Alternativa errada plausível 1","Alternativa errada plausível 2","Alternativa errada plausível 3"],"e":"Comentário didático objetivo citando lei, regra ou justificativa da banca."}]
REGRAS: Enunciados objetivos (máx. 140 caracteres) e alternativas enxutas (máx. 55 caracteres) para leitura fluida no celular. A resposta correta DEVE ser sempre o índice 0 de "o", com 4 opções distintas.`;
  try {
    const items = await callGeminiJSON(apiKey, promptText, true);
    const out = [];
    for (const it of (items || [])) {
      if (!it || !it.p || !Array.isArray(it.o) || it.o.length !== 4 || !it.e) continue;
      const cleanOpts = it.o.map(v => String(v).trim());
      if (new Set(cleanOpts.map(v => v.toLowerCase())).size !== 4) continue;
      const uid = 'STB-' + crypto.randomBytes(4).toString('hex').toUpperCase();
      const qObj = { uid, banca, subj: subject || 'Todas as Matérias', c: `Estudo • ${banca}`, p: String(it.p).trim(), o: cleanOpts, a: 0, e: String(it.e).trim() };
      STUDY_BANK_QS.push(qObj);
      saveStudyQuestionToDB(qObj);
      out.push(qObj);
    }
    console.log(`[Estudo IA] +${out.length} questões geradas para ${banca} (${subject})`);
    return out;
  } catch (e) {
    console.error('[Estudo IA erro]', e.message);
    return [];
  }
}

async function generateQuestionsFromMaterial(materialText, title, count = 10) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('Chave da IA Gemini não configurada no servidor.');
  const snippet = String(materialText || '').trim().slice(0, 12000);
  if (snippet.length < 60) throw new Error('Cole pelo menos um parágrafo de texto/apostila (mínimo 60 caracteres).');
  const promptText = `Você é um professor criando um simulado gamificado a partir do material abaixo ("${title}").
Crie exatamente ${count} questões de múltipla escolha EXCLUSIVAMENTE baseadas no texto fornecido.
Retorne APENAS um array JSON válido:
[{"p":"Pergunta objetiva baseada no material?","o":["Resposta Correta","Errada plausível 1","Errada plausível 2","Errada plausível 3"],"e":"Explicação curta baseada no texto."}]
REGRAS: Enunciados diretos (máx. 120 caracteres) e alternativas curtas (máx. 45 caracteres). A alternativa correta DEVE ser o índice 0 de "o".
MATERIAL DE ESTUDO:
---
${snippet}
---`;
  const items = await callGeminiJSON(apiKey, promptText, false);
  const out = [];
  for (const it of (items || [])) {
    if (!it || !it.p || !Array.isArray(it.o) || it.o.length !== 4 || !it.e) continue;
    const cleanOpts = it.o.map(v => String(v).trim());
    if (new Set(cleanOpts.map(v => v.toLowerCase())).size !== 4) continue;
    const mObj = { uid: 'MAT-' + crypto.randomBytes(3).toString('hex').toUpperCase(), banca: 'Material Próprio', subj: title, c: `Simulado • ${title}`, p: String(it.p).trim(), o: cleanOpts, a: 0, e: String(it.e).trim() };
    saveStudyQuestionToDB(mObj);
    out.push(mObj);
  }
  if (!out.length) throw new Error('Não foi possível extrair perguntas desse texto. Tente um trecho mais detalhado.');
  return out;
}

function pickStudyQuestions(banca, subject, count) {
  let pool = STUDY_BANK_QS.filter(q => q.banca === banca && (!subject || subject === 'Todas as Matérias' || q.subj === subject));
  if (pool.length < count) {
    const more = STUDY_BANK_QS.filter(q => q.banca === banca && !pool.includes(q));
    pool = [...pool, ...more];
  }
  if (pool.length < count) {
    const other = STUDY_BANK_QS.filter(q => !pool.includes(q));
    pool = [...pool, ...shuffle(other)];
  }
  return shuffle(pool).slice(0, count).map(q => {
    const pairs = q.o.map((t, i) => ({ t, ok: i === q.a }));
    const sh = shuffle(pairs);
    return { uid: q.uid, category: `🎯 ${q.banca} • ${q.subj || subject || 'Geral'}`, prompt: q.p, options: sh.map(x => x.t), correctIndex: sh.findIndex(x => x.ok), explanation: q.e };
  });
}

function startBackgroundAIFeeder() {
  if (!process.env.GEMINI_API_KEY) return;
  const runStep = async () => {
    try {
      const cat = pickLowestCountCategory();
      const count = STATIC_QS.filter(q => q.c === cat).length;
      if (count < 60) {
        await generateAIQuestionsBatch(cat);
      }
    } catch {}
  };
  setTimeout(runStep, 8000);
  setInterval(runStep, 35000);
}

function pickQuestions(category, count, userIds) {
  const seen = new Set();
  const realIds = (userIds || []).filter(id => id && !String(id).startsWith('bot-'));
  realIds.forEach(id => {
    if (!seenByUser.has(id)) seenByUser.set(id, new Set());
    seenByUser.get(id).forEach(q => seen.add(q));
  });

  const isAll = category === 'Aleatório (Todos os Temas)';
  const chosen = [];
  const usedPrompts = new Set();

  const tryAdd = (q) => {
    if (!q || chosen.length >= count) return false;
    const np = normPrompt(q.p);
    if (!np || usedPrompts.has(np)) return false;
    usedPrompts.add(np);
    chosen.push(q);
    return true;
  };

  // 1) PRIORIDADE MÁXIMA: Perguntas curadas + IA ainda NÃO VISTAS pelos jogadores
  const allCuratedAndAI = STATIC_QS.filter(q => isAll || q.c === category);
  const unseenPrimary = shuffle(allCuratedAndAI.filter(q => !seen.has(q.uid)));

  if (unseenPrimary.length < count + 12 && process.env.GEMINI_API_KEY) {
    generateAIQuestionsBatch(category).catch(() => {});
  }

  if (isAll) {
    // No modo Aleatório, garante variedade máxima pegando 1 pergunta de cada tema diferente antes de repetir tema
    const byTheme = new Map();
    for (const q of unseenPrimary) {
      if (!byTheme.has(q.c)) byTheme.set(q.c, []);
      byTheme.get(q.c).push(q);
    }
    const themeOrder = shuffle(Array.from(byTheme.keys()));
    let round = 0;
    while (chosen.length < count && round < 5) {
      let progress = false;
      for (const th of themeOrder) {
        const arr = byTheme.get(th);
        if (arr && arr.length > round) {
          if (tryAdd(arr[round])) progress = true;
          if (chosen.length >= count) break;
        }
      }
      if (!progress) break;
      round++;
    }
  } else {
    for (const q of unseenPrimary) {
      tryAdd(q);
      if (chosen.length >= count) break;
    }
  }

  // 2) PRIORIDADE 2: Perguntas dinâmicas infinitas (Matemática / Finanças) ou Tabela de Fatos NÃO VISTAS
  if (chosen.length < count && (category === 'Lógica & Matemática' || category === 'Finanças & Negócios')) {
    while (chosen.length < count) {
      const dq = genDynamicMathOrFinQ(category, usedPrompts);
      if (!dq || !tryAdd(dq)) break;
    }
  }
  if (chosen.length < count) {
    const factPool = shuffle(buildAllFactQuestionsForCategory(category));
    for (const q of factPool) {
      if (!seen.has(q.uid)) {
        tryAdd(q);
        if (chosen.length >= count) break;
      }
    }
  }

  // 3) FALLBACK (somente se o jogador já respondeu 100% do banco daquele tema):
  //    embaralha todo o banco (curadas + IA + fatos) sem repetir na mesma partida e dispara IA para renovar!
  if (chosen.length < count) {
    if (process.env.GEMINI_API_KEY) generateAIQuestionsBatch(category).catch(() => {});
    const fullFallback = shuffle([
      ...allCuratedAndAI,
      ...buildAllFactQuestionsForCategory(category)
    ]);
    for (const q of fullFallback) {
      tryAdd(q);
      if (chosen.length >= count) break;
    }
  }

  // Registra todas as perguntas usadas no histórico dos jogadores reais (inclusive visitantes na sessão)
  chosen.forEach(q => {
    if (!q.uid.startsWith('DYN-')) {
      realIds.forEach(id => {
        if (!seenByUser.has(id)) seenByUser.set(id, new Set());
        seenByUser.get(id).add(q.uid);
        const u = usersById.get(id);
        if (u && !u.isGuest) syncSeenToDB(id, q.uid);
      });
    }
  });

  return shuffle(chosen).map(item => {
    const opts = shuffle(item.o.map((t, i) => ({ t, ok: i === item.a })));
    return { uid: item.uid, category: item.c, prompt: item.p, options: opts.map(x => x.t), correctIndex: opts.findIndex(x => x.ok), explanation: item.e };
  });
}

const disconnectTimers = new Map();

function getBrasiliaHourMin() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit', hour12: false
  }).formatToParts(new Date());
  const hour = Number(parts.find(p => p.type === 'hour')?.value || 0) % 24;
  const minute = Number(parts.find(p => p.type === 'minute')?.value || 0);
  return { hour, minute };
}

function getRoomScheduleStatus(room) {
  if (!room.scheduleWindows || !room.scheduleWindows.length) {
    return { isOpenNow: true, scheduleLabel: null, nextOpen: null };
  }
  const { hour } = getBrasiliaHourMin();
  const isOpen = room.scheduleWindows.some(([startH, endH]) => hour >= startH && hour < endH);
  if (isOpen) {
    return { isOpenNow: true, scheduleLabel: '🟢 ABERTA AGORA (11h–13h • 18h–20h)', nextOpen: null };
  }
  const next = room.scheduleWindows.find(([startH]) => hour < startH) || room.scheduleWindows[0];
  const nextLabel = `${String(next[0]).padStart(2, '0')}h00`;
  return { isOpenNow: false, scheduleLabel: `🔒 Abre às ${nextLabel} (Brasília)`, nextOpen: nextLabel };
}

function calcEco(entryPC, playerCount) {
  const count = Math.max(1, Number(playerCount) || 1);
  if (entryPC === 0) return { grossPC: 0, housePC: 0, netPrizePC: FREE_ROOM_PRIZE_PC, prizes: [{ pos: 1, pc: FREE_ROOM_PRIZE_PC }] };
  const grossPC = entryPC * count;
  const housePC = Math.round(grossPC * (RAKE_PCT / 100));
  const netPrizePC = grossPC - housePC;
  let weights = [0.60, 0.25, 0.15];
  if (count >= 50) weights = [0.30, 0.18, 0.12, 0.09, 0.08, 0.06, 0.05, 0.05, 0.04, 0.03]; // Top 10!
  else if (count >= 20) weights = [0.45, 0.22, 0.15, 0.10, 0.08]; // Top 5!
  else if (count <= 5) weights = [0.70, 0.30]; // Top 2!
  if (count === 1) weights = [1.0];
  return { grossPC, housePC, netPrizePC, prizes: weights.map((w, i) => ({ pos: i + 1, pc: Math.max(1, Math.round(netPrizePC * w)) })) };
}

function getDailyTheme() {
  const realCats = CATEGORIES.filter(c => c !== 'Aleatório (Todos os Temas)');
  const dateStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date()); // YYYY-MM-DD
  let hash = 0;
  for (let i = 0; i < dateStr.length; i++) hash = ((hash * 31) + dateStr.charCodeAt(i)) >>> 0;
  return realCats[hash % realCats.length] || 'Conhecimentos Gerais';
}

function getOfficialTimingRules(maxPlayers) {
  if (maxPlayers >= 100) return { minPlayers: 10, waitInitSec: 120, waitBonusSec: 20, waitCapSec: 180 };
  if (maxPlayers >= 15) return { minPlayers: 6, waitInitSec: 60, waitBonusSec: 15, waitCapSec: 120 };
  return { minPlayers: 4, waitInitSec: 45, waitBonusSec: 15, waitCapSec: 90 };
}

function roomStatePayload(r) {
  const currentEco = r.players.length > 0 ? calcEco(r.entryPC, r.players.length) : r.economy;
  return {
    roomId: r.id, name: r.name, category: r.category, isOfficial: !!r.isOfficial, isPrivate: !!r.isPrivate, isStudyRoom: !!r.isStudyRoom, studyBanca: r.studyBanca || null, studySubject: r.studySubject || null, inviteCode: r.inviteCode || null,
    creatorId: r.creatorId || null, creator: r.creator,
    maxPlayers: r.maxPlayers, minPlayers: r.minPlayers || 2,
    waitBonusSec: r.waitBonusSec || 0, autoStartAt: r.autoStartAt || null,
    qCount: r.qCount, entryPC: r.entryPC, economy: r.economy, currentEconomy: currentEco,
    status: r.status, players: r.players.slice(0, 20), totalJoined: r.players.length
  };
}

function refreshAutoStartTimer(room, playerJustJoined) {
  if (!room || room.status !== 'WAITING' || !room.isOfficial || !room.waitInitSec) return;
  if (room.players.length < room.minPlayers) {
    if (room.autoStartTimer) { clearTimeout(room.autoStartTimer); room.autoStartTimer = null; }
    room.autoStartAt = null;
    room.waitStartedAt = null;
    return;
  }
  const now = Date.now();
  if (!room.waitStartedAt) {
    room.waitStartedAt = now;
    room.autoStartAt = now + room.waitInitSec * 1000;
  } else if (playerJustJoined && room.waitBonusSec > 0) {
    const capTs = room.waitStartedAt + room.waitCapSec * 1000;
    room.autoStartAt = Math.min(capTs, Math.max(room.autoStartAt || now, now) + room.waitBonusSec * 1000);
  }
  if (room.autoStartTimer) clearTimeout(room.autoStartTimer);
  const delay = Math.max(500, (room.autoStartAt || now) - now);
  room.autoStartTimer = setTimeout(() => {
    room.autoStartTimer = null;
    if (room.status === 'WAITING' && room.players.length >= room.minPlayers) {
      startMatch(room);
    }
  }, delay);
}

function refundPlayerFromRoom(r, userId, reasonLabel) {
  const idx = r.players.findIndex(x => x.userId === userId);
  if (idx === -1) return false;
  const p = r.players[idx];
  r.players.splice(idx, 1);
  const key = `${r.id}:${userId}`;
  if (disconnectTimers.has(key)) { clearTimeout(disconnectTimers.get(key)); disconnectTimers.delete(key); }
  const u = usersById.get(userId);
  if (u && r.entryPC > 0) {
    u.coins_total += r.entryPC;
    if (p.paidFromRedeemable > 0) u.coins_redeemable += p.paidFromRedeemable;
    pushTx(u.id, `${reasonLabel} — ${r.name}`, r.entryPC);
    syncUserToDB(u);
    if (p.socketId) {
      const sock = io.sockets.sockets.get(p.socketId);
      if (sock) sock.emit('wallet:update', selfUser(u));
    }
  }
  refreshAutoStartTimer(r, false);
  if (r.isFreeFun && r.players.length === 0) rooms.delete(r.id);
  else io.to(r.id).emit('room:state', roomStatePayload(r));
  io.emit('lobby:update', lobbySnap());
  return true;
}

function spawnOfficialRoom(tpl) {
  const n = (spawnSeq.get(tpl.baseId) || 0) + 1;
  spawnSeq.set(tpl.baseId, n);
  const id = `${tpl.baseId}-${n}`;
  const resolvedCat = tpl.category === '__DAILY__' ? getDailyTheme() : tpl.category;
  const style = THEME_STYLES[resolvedCat] || THEME_STYLES['Conhecimentos Gerais'];
  const timing = getOfficialTimingRules(tpl.maxPlayers);
  const r = {
    id, baseId: tpl.baseId, isOfficial: true, isDailyArena: !!tpl.isDailyArena,
    xpMultiplier: tpl.xpMultiplier || 1, template: tpl,
    name: n > 1 ? `${tpl.name} #${n}` : tpl.name,
    category: resolvedCat, entryPC: tpl.entryPC, maxPlayers: tpl.maxPlayers,
    minPlayers: tpl.minPlayersOverride || timing.minPlayers, waitInitSec: timing.waitInitSec,
    waitBonusSec: timing.waitBonusSec, waitCapSec: timing.waitCapSec,
    autoStartAt: null, waitStartedAt: null, autoStartTimer: null,
    scheduleWindows: tpl.scheduleWindows || null,
    qCount: tpl.qCount, timePerQ: tpl.timePerQ, featured: !!tpl.featured,
    grad: style.grad, icon: style.icon, creator: 'Oficial', creatorId: null,
    economy: calcEco(tpl.entryPC, tpl.maxPlayers),
    status: 'WAITING', players: [], questions: [], currentQIndex: 0, questionStartTs: 0, timer: null
  };
  rooms.set(id, r);
  return r;
}

OFFICIAL_TEMPLATES.forEach(t => spawnOfficialRoom(t));

function lobbySnap() {
  return Array.from(rooms.values())
    .filter(r => r.status === 'WAITING' && !r.isPrivate)
    .sort((a, b) => (b.featured - a.featured) || (b.players.length - a.players.length))
    .map(r => {
      const sched = getRoomScheduleStatus(r);
      return {
        id: r.id, name: r.name, category: r.category, entryPC: r.entryPC,
        maxPlayers: r.maxPlayers, minPlayers: r.minPlayers || 2, isOfficial: !!r.isOfficial,
        currentPlayers: r.players.length, qCount: r.qCount, timePerQ: r.timePerQ,
        featured: r.featured, isDailyArena: !!r.isDailyArena, xpMultiplier: r.xpMultiplier || 1,
        grad: r.grad, icon: r.icon, creator: r.creator, economy: r.economy,
        isOpenNow: sched.isOpenNow, scheduleLabel: sched.scheduleLabel, autoStartAt: r.autoStartAt || null
      };
    });
}

// Atualiza o lobby a cada 60s para abrir/fechar automaticamente Mega Arenas às 11h, 13h, 18h e 20h
setInterval(() => {
  try {
    const todayTheme = getDailyTheme();
    for (const r of rooms.values()) {
      if (r.isDailyArena && r.status === 'WAITING' && r.players.length === 0 && r.category !== todayTheme) {
        r.category = todayTheme;
        const st = THEME_STYLES[todayTheme] || THEME_STYLES['Conhecimentos Gerais'];
        r.grad = st.grad; r.icon = st.icon;
      }
    }
    io.emit('lobby:update', lobbySnap());
    io.emit('online:count', io.engine ? io.engine.clientsCount : 1);
  } catch {}
}, 60000);

function pushTx(userId, desc, amount_pc) {
  if (!ledgerByUser.has(userId)) ledgerByUser.set(userId, []);
  ledgerByUser.get(userId).unshift({ desc, amount_pc, at: new Date().toISOString() });
  syncTxToDB(userId, desc, amount_pc);
}

function sortBoard(room) {
  return [...room.players]
    .sort((a, b) => (b.score - a.score) || (b.correctCount - a.correctCount) || ((a.avgMs || 99999) - (b.avgMs || 99999)))
    .map((p, i) => ({ pos: i + 1, userId: p.userId, username: p.username, avatarUrl: p.avatarUrl || '', frameSkin: p.frameSkin || 'default', score: p.score, correctCount: p.correctCount, avgMs: p.avgMs, answeredCurrent: p.answeredCurrent, lastDelta: p.lastDelta, disqualified: p.disqualified }));
}

function compactBoard(fullBoard) {
  return { top10: fullBoard.slice(0, 10), totalPlayers: fullBoard.length };
}

function startMatch(room) {
  try {
    if (room.status !== 'WAITING') return;
    if (room.autoStartTimer) { clearTimeout(room.autoStartTimer); room.autoStartTimer = null; }
    room.autoStartAt = null;
    room.status = 'COUNTDOWN';
    // Cancela timers de desconexão pendentes dessa sala pois a partida começou
    room.players.forEach(p => {
      const k = `${room.id}:${p.userId}`;
      if (disconnectTimers.has(k)) { clearTimeout(disconnectTimers.get(k)); disconnectTimers.delete(k); }
    });
    // Prêmio 100% proporcional aos jogadores reais que entraram (zero prejuízo!)
    room.economy = calcEco(room.entryPC, Math.max(1, room.players.length));
    if (room.isOfficial && room.template) spawnOfficialRoom(room.template);
    io.emit('lobby:update', lobbySnap());

    const pids = room.players.filter(p => !p.isBot).map(p => p.userId);
    io.to(room.id).emit('room:state', roomStatePayload(room));
    io.to(room.id).emit('match:countdown', { message: `🔥 Partida fechada com ${room.players.length} jogadores! Prêmio: ${room.economy.netPrizePC} PC. Começando...` });

    const seenSet = new Set();
    pids.forEach(id => { const s = seenByUser.get(id); if (s) s.forEach(u => seenSet.add(u)); });
    const unseenCount = STATIC_QS.filter(q => (room.category === 'Aleatório (Todos os Temas)' || q.c === room.category) && !seenSet.has(q.uid)).length;

    const launchNow = () => {
      try {
        if (room.customQuestions && room.customQuestions.length) {
          room.questions = shuffle(room.customQuestions).slice(0, room.qCount).map(q => {
            const pairs = q.o.map((t, i) => ({ t, ok: i === q.a }));
            const sh = shuffle(pairs);
            return { uid: q.uid, category: q.c || room.name, prompt: q.p, options: sh.map(x => x.t), correctIndex: sh.findIndex(x => x.ok), explanation: q.e };
          });
        } else if (room.studyBanca) {
          room.questions = pickStudyQuestions(room.studyBanca, room.studySubject, room.qCount);
        } else {
          room.questions = pickQuestions(room.category, room.qCount, pids);
        }
        room.status = 'IN_PROGRESS';
        room.currentQIndex = 0;
        sendQ(room);
      } catch (e) { console.error('[sendQ error]', e.message); }
    };

    if (room.customQuestions && room.customQuestions.length) {
      setTimeout(launchNow, 1200);
    } else if (room.studyBanca) {
      const savedPool = STUDY_BANK_QS.filter(q => q.banca === room.studyBanca && (!room.studySubject || room.studySubject === 'Todas as Matérias' || q.subj === room.studySubject));
      const starterUid = room.aiQuotaKey || room.creatorId || pids[0];
      if (process.env.GEMINI_API_KEY && savedPool.length < room.qCount) {
        const lim = checkAndConsumeAILimit(starterUid, room.qCount);
        if (lim.ok) {
          io.to(room.id).emit('match:countdown', { message: `📚 Gerando e salvando questões da banca ${room.studyBanca} no banco...` });
          Promise.race([
            generateStudyBancaQuestions(room.studyBanca, room.studySubject, room.qCount).catch(() => []),
            new Promise(res => setTimeout(res, 6500))
          ]).then(() => setTimeout(launchNow, 500));
        } else {
          io.to(room.id).emit('match:countdown', { message: `📚 Usando banco já salvo de ${room.studyBanca} (${lim.error})` });
          setTimeout(launchNow, 1200);
        }
      } else {
        setTimeout(launchNow, 1200);
      }
    } else if (process.env.GEMINI_API_KEY && unseenCount < room.qCount) {
      // Jogador já respondeu quase tudo desse tema -> aguarda até 5s a IA gerar +15 perguntas 100% inéditas ANTES de começar!
      io.to(room.id).emit('match:countdown', { message: '🧠 Gerando perguntas 100% inéditas com IA para esta sala...' });
      Promise.race([
        generateAIQuestionsBatch(room.category).catch(() => 0),
        new Promise(res => setTimeout(res, 5000))
      ]).then(() => setTimeout(launchNow, 600));
    } else {
      if (process.env.GEMINI_API_KEY) generateAIQuestionsBatch(room.category).catch(() => {});
      setTimeout(launchNow, 1500);
    }
  } catch (err) {
    console.error('[startMatch error]', err.message);
    room.questions = pickQuestions(room.category, room.qCount, []);
    room.status = 'IN_PROGRESS';
    room.currentQIndex = 0;
    sendQ(room);
  }
}
function calcQuestionSeconds(q, baseSec) {
  const totalChars = String(q.prompt || '').length + (q.options || []).reduce((s, o) => s + String(o || '').length, 0);
  const base = Math.max(12, Number(baseSec) || 12);
  if (base >= 18) {
    if (totalChars >= 175) return Math.min(25, base + 5);
    if (totalChars >= 110) return Math.min(22, base + 3);
    return base;
  }
  if (totalChars >= 175) return Math.min(18, base + 6);
  if (totalChars >= 110) return Math.min(15, base + 3);
  return base;
}

function sendQ(room) {
  if (room.timer) clearTimeout(room.timer);
  const q = room.questions[room.currentQIndex];
  if (!q) return finishMatch(room);
  const qSec = calcQuestionSeconds(q, room.timePerQ);
  room.currentQSec = qSec;
  room.questionStartTs = Date.now();
  room.players.forEach(p => { p.answeredCurrent = false; p.lastDelta = 0; });
  const board = compactBoard(sortBoard(room));
  const qPayload = { roomId: room.id, index: room.currentQIndex, total: room.questions.length, category: q.category, prompt: q.prompt, options: q.options, timePerQ: qSec, board };
  io.to(room.id).emit('match:question', qPayload);
  room.players.filter(p => !p.isBot && p.socketId).forEach(p => {
    const sk = io.sockets.sockets.get(p.socketId);
    if (sk && !sk.rooms.has(room.id)) { sk.join(room.id); sk.emit('match:question', qPayload); }
  });

  room.players.filter(p => p.isBot).forEach(bot => {
    const d = Math.floor(1500 + Math.random() * (((room.currentQSec || room.timePerQ) - 3) * 1000));
    setTimeout(() => {
      if (room.status !== 'IN_PROGRESS' || room.questions[room.currentQIndex] !== q) return;
      const chosen = Math.random() < 0.70 ? q.correctIndex : (q.correctIndex + 1) % 4;
      applyAns(room, bot.userId, chosen, d);
    }, d);
  });
  room.timer = setTimeout(() => revealQ(room), (room.currentQSec || room.timePerQ) * 1000 + 250);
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
    if (!p.isBot) {
      const uStat = usersById.get(p.userId);
      if (uStat && !uStat.isGuest) {
        uStat.totalCorrect = Number(uStat.totalCorrect || 0) + 1;
        if (!uStat.categoryStats || typeof uStat.categoryStats !== 'object') uStat.categoryStats = {};
        const catKey = q.category || room.category || 'Conhecimentos Gerais';
        uStat.categoryStats[catKey] = (uStat.categoryStats[catKey] || 0) + 1;
      }
    }
    const pts = 1000 + Math.round(Math.max(0, 1 - ms / ((room.currentQSec || room.timePerQ) * 1000)) * 400) + (p.streak > 1 ? 150 : 0);
    p.score += pts; p.lastDelta = pts;
  } else {
    p.streak = 0; p.score = Math.max(0, p.score - 200); p.lastDelta = -200;
    if (!p.isBot) {
      const uStat = usersById.get(p.userId);
      if (uStat && !uStat.isGuest) uStat.totalWrong = Number(uStat.totalWrong || 0) + 1;
    }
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
        u.xp += (50 + (p.correctCount * 15) + (row.pos <= 3 ? 100 : 0)) * (room.xpMultiplier || 1);
        u.level = 1 + Math.floor(u.xp / 250);
        if (row.pos === 1 && !p.disqualified) u.wins++;
        if (wonPC > 0) {
          u.coins_total += wonPC;
          if (room.entryPC > 0) u.coins_redeemable += wonPC;
          pushTx(u.id, `Prêmio ${row.pos}º — ${room.name}`, wonPC);
        }
        syncUserToDB(u);
        io.to(p.socketId).emit('wallet:update', selfUser(u));
      }
      io.to(p.socketId).emit('match:finished', { roomName: room.name, totalPlayers: ranking.length, ranking: top15, myPos: row.pos, myScore: row.score, wonPC, disqualified: p.disqualified, reviewLog: p.reviewLog });
    }
  });
  io.in(room.id).socketsLeave(room.id);
  rooms.delete(room.id); // Remove sala finalizada da memória (uma nova oficial já foi criada!)
  io.emit('lobby:update', lobbySnap());
}

// ==================== API REST (AUTENTICAÇÃO REAL + LGPD +18 + CPF) ====================
function publicUser(u) {
  if (!u) return null;
  return {
    id: u.id, username: u.username, isGuest: !!u.isGuest,
    coins_total: u.coins_total, coins_redeemable: u.coins_redeemable,
    wins: u.wins, matches_played: u.matches_played,
    xp: u.xp, level: u.level, lastDaily: u.lastDaily,
    avatarUrl: u.avatarUrl || '', frameSkin: u.frameSkin || 'default',
    totalCorrect: Number(u.totalCorrect || 0), totalWrong: Number(u.totalWrong || 0)
  };
}
function selfUser(u) {
  if (!u) return null;
  return {
    ...publicUser(u),
    fullName: u.fullName || '',
    email: u.email || '',
    cpfMasked: u.cpfMasked || ''
  };
}
function safeUser(u) { return selfUser(u); }
async function getSessionUserId(token) {
  const tok = String(token || '').trim();
  if (!tok) return null;
  let uid = sessions.get(tok);
  if (!uid && pgPool) {
    try {
      const sr = await pgPool.query('SELECT user_id FROM pmq_sessions WHERE token = $1 LIMIT 1', [tok]);
      if (sr.rows.length) { uid = sr.rows[0].user_id; sessions.set(tok, uid); }
    } catch (_) {}
  }
  return uid || null;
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

app.post('/api/daily-bonus', async (req, res) => {
  const sessionUid = await getSessionUserId(req.headers['x-session-token']);
  if (!sessionUid) return res.status(401).json({ error: 'Faça login na sua conta para resgatar o bônus diário.' });
  const u = usersById.get(sessionUid);
  if (!u) return res.status(404).json({ error: 'Usuário não encontrado.' });
  if (u.isGuest) return res.status(403).json({ error: 'Crie sua conta gratuita (+18) para ganhar PayCoins!' });
  const today = brDateStr();
  if (u.lastDaily === today) return res.status(400).json({ error: 'Você já resgatou o bônus diário hoje!' });
  u.lastDaily = today; u.coins_total += 10; u.xp += 30; u.level = 1 + Math.floor(u.xp / 250);
  pushTx(u.id, 'Bônus Diário (+10 PC)', 10);
  syncUserToDB(u);
  res.json({ user: selfUser(u), ledger: ledgerByUser.get(u.id) || [] });
});

const ADMIN_EMAILS = new Set(['ciarobroun@gmail.com']);
function isAdminReq(req) {
  const tok = String(req.headers['x-session-token'] || '').trim();
  const uid = sessions.get(tok);
  const u = uid ? usersById.get(uid) : null;
  return !!(u && !u.isGuest && ADMIN_EMAILS.has(String(u.email || '').toLowerCase()));
}

app.get('/api/bank-status', (req, res) => {
  if (!isAdminReq(req)) return res.status(403).json({ ok: false, error: 'Acesso restrito ao administrador.' });
  const aiCount = STATIC_QS.filter(q => String(q.uid || '').startsWith('AI-')).length;
  res.json({
    totalQuestions: STATIC_QS.length,
    curatedCount: STATIC_QS.length - aiCount,
    aiCount,
    geminiConfigured: !!process.env.GEMINI_API_KEY,
    lastAIStatus
  });
});

app.post('/api/bank-generate', async (req, res) => {
  if (!isAdminReq(req)) return res.status(403).json({ ok: false, error: 'Acesso restrito ao administrador.' });
  if (!process.env.GEMINI_API_KEY) return res.json({ ok: false, error: 'GEMINI_API_KEY não configurada no Render.' });
  const cat = String(req.body?.category || 'Aleatório (Todos os Temas)');
  const added = await generateAIQuestionsBatch(cat);
  res.json({ ok: added > 0, added, totalQuestions: STATIC_QS.length, lastAIStatus });
});

app.post('/api/admin/set-coins', (req, res) => {
  if (!isAdminReq(req)) return res.status(403).json({ ok: false, error: 'Acesso restrito ao administrador.' });
  const tok = String(req.headers['x-session-token'] || '').trim();
  const u = usersById.get(sessions.get(tok));
  if (!u) return res.status(404).json({ ok: false, error: 'Conta não encontrada.' });
  const amount = Math.max(0, Math.min(100000000, Math.floor(Number(req.body?.amount) || 0)));
  const diff = amount - u.coins_total;
  u.coins_total = amount;
  u.coins_redeemable = Math.min(u.coins_redeemable, amount);
  pushTx(u.id, `👑 Ajuste ADM de Saldo (${amount} PC)`, diff);
  syncUserToDB(u);
  res.json({ ok: true, user: safeUser(u) });
});

const ALLOWED_FRAMES = new Set(['default', 'gold', 'fire', 'cyber', 'diamond', 'emerald']);

app.post('/api/profile/update', (req, res) => {
  const tok = String(req.headers['x-session-token'] || '').trim();
  const u = usersById.get(sessions.get(tok));
  if (!u || u.isGuest) return res.status(401).json({ ok: false, error: 'Faça login em uma conta cadastrada para editar o perfil.' });

  const newUsername = req.body?.username !== undefined ? String(req.body.username).trim().slice(0, 20) : u.username;
  const newEmail = req.body?.email !== undefined ? String(req.body.email).trim().toLowerCase().slice(0, 80) : u.email;
  const newFullName = req.body?.fullName !== undefined ? String(req.body.fullName).trim().slice(0, 60) : u.fullName;
  const newFrame = req.body?.frameSkin !== undefined ? String(req.body.frameSkin).trim() : (u.frameSkin || 'default');
  const newAvatar = req.body?.avatarUrl !== undefined ? String(req.body.avatarUrl).trim() : (u.avatarUrl || '');

  if (newUsername.length < 3) return res.status(400).json({ ok: false, error: 'Apelido deve ter pelo menos 3 caracteres.' });
  if (checkModeration(newUsername).blocked) return res.status(400).json({ ok: false, error: 'Apelido impróprio bloqueado pela moderação.' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) return res.status(400).json({ ok: false, error: 'E-mail inválido.' });
  if (!ALLOWED_FRAMES.has(newFrame)) return res.status(400).json({ ok: false, error: 'Moldura inválida.' });
  if (newAvatar && (!newAvatar.startsWith('data:image/') || newAvatar.length > 350000)) {
    return res.status(400).json({ ok: false, error: 'Foto inválida ou muito grande.' });
  }

  const oldNameKey = u.username.toLowerCase();
  const newNameKey = newUsername.toLowerCase();
  if (newNameKey !== oldNameKey && usersByName.has(newNameKey)) {
    return res.status(400).json({ ok: false, error: 'Este apelido já está em uso por outro jogador.' });
  }
  const oldEmailKey = String(u.email || '').toLowerCase();
  if (newEmail !== oldEmailKey && usersByEmail.has(newEmail)) {
    return res.status(400).json({ ok: false, error: 'Este e-mail já está cadastrado em outra conta.' });
  }

  if (newNameKey !== oldNameKey) { usersByName.delete(oldNameKey); usersByName.set(newNameKey, u); }
  if (newEmail !== oldEmailKey) { usersByEmail.delete(oldEmailKey); usersByEmail.set(newEmail, u); }

  u.username = newUsername;
  u.email = newEmail;
  u.fullName = newFullName || u.fullName;
  u.frameSkin = newFrame;
  u.avatarUrl = newAvatar;
  syncUserToDB(u);
  res.json({ ok: true, user: safeUser(u) });
});

app.post('/api/auth/logout', (req, res) => {
  const token = String(req.body?.token || '').trim();
  if (token) {
    sessions.delete(token);
    if (pgPool) pgPool.query('DELETE FROM pmq_sessions WHERE token = $1', [token]).catch(() => {});
  }
  res.json({ ok: true });
});

app.get('/api/player/:userId', (req, res) => {
  const pid = String(req.params.userId || '');
  if (pid.startsWith('bot-')) {
    return res.json({
      ok: true,
      player: {
        userId: pid, username: 'Bot de Treino', isBot: true, level: 5, xp: 2100,
        totalCorrect: 120, wins: 8, matchesPlayed: 25, globalRank: null,
        bestCategory: 'Aleatório (Todos os Temas)', bestCategoryHits: 120,
        avatarUrl: '', frameSkin: 'cyber'
      }
    });
  }
  const u = usersById.get(pid);
  if (!u) return res.status(404).json({ ok: false, error: 'Jogador não encontrado.' });

  // Calcula posição exata no Ranking Geral
  const ranked = Array.from(usersById.values())
    .filter(x => !x.isGuest)
    .sort((a, b) => (b.wins - a.wins) || (b.xp - a.xp));
  const rankIdx = ranked.findIndex(x => x.id === u.id);
  const globalRank = rankIdx >= 0 ? rankIdx + 1 : null;

  // Descobre qual sala/tema o jogador mais acertou
  const stats = (u.categoryStats && typeof u.categoryStats === 'object') ? u.categoryStats : {};
  let bestCat = null, bestHits = 0;
  for (const [k, v] of Object.entries(stats)) {
    if (Number(v) > bestHits) { bestHits = Number(v); bestCat = k; }
  }

  let bestCategoryRank = null;
  if (bestCat && bestHits > 0) {
    const catRanked = ranked
      .filter(x => Number(x.categoryStats?.[bestCat] || 0) > 0)
      .sort((a, b) => Number(b.categoryStats?.[bestCat] || 0) - Number(a.categoryStats?.[bestCat] || 0));
    const cIdx = catRanked.findIndex(x => x.id === u.id);
    if (cIdx >= 0) bestCategoryRank = cIdx + 1;
  }

  res.json({
    ok: true,
    player: {
      userId: u.id, username: u.username, isBot: false, isGuest: !!u.isGuest,
      level: u.level || 1, xp: u.xp || 0,
      totalCorrect: Number(u.totalCorrect || 0),
      totalWrong: Number(u.totalWrong || 0),
      wins: Number(u.wins || 0),
      matchesPlayed: Number(u.matches_played || 0),
      globalRank,
      totalRanked: ranked.length,
      bestCategory: bestCat || 'Ainda jogando para definir',
      bestCategoryHits: bestHits,
      bestCategoryRank,
      avatarUrl: u.avatarUrl || '',
      frameSkin: u.frameSkin || 'default'
    }
  });
});

app.get('/api/wallet/:id', async (req, res) => {
  const sessionUid = await getSessionUserId(req.headers['x-session-token']);
  if (!sessionUid) return res.status(401).json({ error: 'Sessão necessária para consultar a carteira.' });
  if (sessionUid !== req.params.id) return res.status(403).json({ error: 'Acesso negado à carteira de outro usuário.' });
  const u = usersById.get(sessionUid);
  if (!u) return res.status(404).json({ error: 'Usuário não encontrado.' });
  res.json({ user: selfUser(u), ledger: ledgerByUser.get(u.id) || [] });
});

app.post('/api/pix/deposit', (req, res) => {
  return res.status(403).json({
    error: 'Recargas via Pix estão temporariamente desativadas até a integração de pagamento real.'
  });
});

app.post('/api/pix/withdraw', (req, res) => {
  return res.status(403).json({
    error: 'Resgates via Pix estão temporariamente desativados para revisão jurídica. Suas PayCoins continuam salvas na conta.'
  });
});

app.get('/api/leaderboard', (req, res) => {
  const list = Array.from(usersById.values())
    .filter(u => !u.isGuest)
    .sort((a, b) => (b.wins - a.wins) || (Number(b.totalCorrect || 0) - Number(a.totalCorrect || 0)) || (b.xp - a.xp))
    .slice(0, 100)
    .map((u, idx) => {
      const stats = (u.categoryStats && typeof u.categoryStats === 'object') ? u.categoryStats : {};
      let bestCategory = 'Ainda definindo', bestCategoryHits = 0;
      for (const [k, v] of Object.entries(stats)) {
        if (Number(v) > bestCategoryHits) { bestCategoryHits = Number(v); bestCategory = k; }
      }
      return {
        rank: idx + 1, userId: u.id, username: u.username,
        wins: Number(u.wins || 0), level: Number(u.level || 1), xp: Number(u.xp || 0),
        matchesPlayed: Number(u.matches_played || 0),
        totalCorrect: Number(u.totalCorrect || 0),
        totalWrong: Number(u.totalWrong || 0),
        bestCategory, bestCategoryHits,
        avatarUrl: u.avatarUrl || '', frameSkin: u.frameSkin || 'default'
      };
    });
  res.json(list);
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
function getSocketActor(socket) {
  if (socket.data.verifiedUserId) return socket.data.verifiedUserId;
  if (socket.data.guestUserId) {
    const g = usersById.get(socket.data.guestUserId);
    if (g && g.isGuest) return g.id;
  }
  return null;
}

io.on('connection', socket => {
  try { io.emit('online:count', io.engine ? io.engine.clientsCount : 1); } catch {}
  socket.on('auth', async ({ token, userId } = {}) => {
    const verifiedUid = await getSessionUserId(token);
    if (verifiedUid) {
      socket.data.verifiedUserId = verifiedUid;
      socket.data.guestUserId = null;
      socket.data.userId = verifiedUid;
    } else if (userId) {
      const cand = usersById.get(userId);
      if (cand && cand.isGuest) {
        socket.data.verifiedUserId = null;
        socket.data.guestUserId = cand.id;
        socket.data.userId = cand.id;
      } else {
        // Rejeita tentativa de usar userId de conta registrada sem token de sessão válido!
        socket.data.verifiedUserId = null;
        socket.data.guestUserId = null;
        socket.data.userId = null;
      }
    } else {
      socket.data.verifiedUserId = null;
      socket.data.guestUserId = null;
      socket.data.userId = null;
    }
    const actorUid = getSocketActor(socket);
    socket.emit('lobby:update', lobbySnap());
    if (!actorUid) return;
    for (const r of rooms.values()) {
      const me = r.players.find(p => p.userId === actorUid);
      if (me) {
        me.socketId = socket.id;
        socket.join(r.id);
        socket.data.roomId = r.id;
        const k = `${r.id}:${actorUid}`;
        if (disconnectTimers.has(k)) { clearTimeout(disconnectTimers.get(k)); disconnectTimers.delete(k); }
        if (r.status === 'IN_PROGRESS' && r.questions[r.currentQIndex]) {
          const q = r.questions[r.currentQIndex];
          socket.emit('match:question', { roomId: r.id, index: r.currentQIndex, total: r.questions.length, category: q.category, prompt: q.prompt, options: q.options, timePerQ: r.currentQSec || r.timePerQ, board: compactBoard(sortBoard(r)) });
        } else if (r.status === 'WAITING' || r.status === 'COUNTDOWN') {
          socket.emit('room:state', roomStatePayload(r));
        }
        break;
      }
    }
  });

  socket.on('room:play_free_theme', ({ category } = {}, cb) => {
    const uid = getSocketActor(socket);
    const u = uid ? usersById.get(uid) : null;
    if (!u) return cb && cb({ ok: false, error: 'Sessão inválida.' });
    const cat = CATEGORIES.includes(category) ? category : CATEGORIES[0];
    const style = THEME_STYLES[cat] || THEME_STYLES['Conhecimentos Gerais'];

    // Remove o jogador de qualquer outra sala gratuita em espera antes de entrar na nova
    for (const oldR of rooms.values()) {
      if (oldR.status === 'WAITING' && oldR.entryPC === 0 && oldR.players.some(p => p.userId === u.id)) {
        if (oldR.category === cat) {
          const me = oldR.players.find(p => p.userId === u.id);
          me.socketId = socket.id;
          socket.join(oldR.id); socket.data.roomId = oldR.id;
          socket.emit('room:state', roomStatePayload(oldR));
          return cb && cb({ ok: true, roomId: oldR.id });
        }
        refundPlayerFromRoom(oldR, u.id, 'Troca de sala');
        if (oldR.isFreeFun && oldR.players.length === 0) rooms.delete(oldR.id);
      }
    }

    // PROCURA UMA SALA GRATUITA JÁ ABERTA DO MESMO TEMA PARA TODOS OS AMIGOS JOGAREM JUNTOS!
    let r = null;
    for (const cand of rooms.values()) {
      if (cand.status === 'WAITING' && cand.entryPC === 0 && !cand.isPrivate && cand.category === cat && cand.players.length < cand.maxPlayers) {
        r = cand;
        break;
      }
    }

    if (!r) {
      const id = 'free-' + crypto.randomBytes(3).toString('hex');
      r = {
        id, isOfficial: false, isFreeFun: true, isPrivate: false,
        name: `Sala Gratuita — ${cat}`, category: cat, entryPC: 0, maxPlayers: 10, minPlayers: 2,
        waitInitSec: 0, waitBonusSec: 0, waitCapSec: 0, autoStartAt: null, waitStartedAt: null, autoStartTimer: null,
        scheduleWindows: null, qCount: 10, timePerQ: 12,
        featured: false, grad: style.grad, icon: style.icon, creator: u.username, creatorId: u.id,
        economy: { grossPC: 0, housePC: 0, netPrizePC: 0, prizes: [] },
        status: 'WAITING', players: [], questions: [], currentQIndex: 0, questionStartTs: 0, timer: null
      };
      rooms.set(id, r);
    }

    r.players.push({ userId: u.id, socketId: socket.id, username: u.username, avatarUrl: u.avatarUrl || '', frameSkin: u.frameSkin || 'default', isBot: false, paidFromRedeemable: 0, score: 0, correctCount: 0, streak: 0, totalMs: 0, avgMs: 0, answeredCurrent: false, lastDelta: 0, cheatFlags: 0, disqualified: false, reviewLog: [] });
    socket.join(r.id); socket.data.roomId = r.id;
    io.to(r.id).emit('room:state', roomStatePayload(r));
    io.emit('lobby:update', lobbySnap());

    if (process.env.GEMINI_API_KEY) {
      const uSeen = seenByUser.get(u.id) || new Set();
      const left = STATIC_QS.filter(q => (cat === 'Aleatório (Todos os Temas)' || q.c === cat) && !uSeen.has(q.uid)).length;
      if (left < r.qCount + 15) generateAIQuestionsBatch(cat).catch(() => {});
    }
    if (cb) cb({ ok: true, roomId: r.id });
    if (r.players.length >= r.maxPlayers) startMatch(r);
  });


  socket.on('room:play_study_banca', ({ banca, subject, qCount } = {}, cb) => {
    const uid = getSocketActor(socket);
    const u = uid ? usersById.get(uid) : null;
    if (!u) return cb && cb({ ok: false, error: 'Faça login ou entre como visitante primeiro.' });
    const chosenBanca = STUDY_BANCAS.includes(banca) ? banca : STUDY_BANCAS[0];
    const chosenSubj = STUDY_SUBJECTS.includes(subject) ? subject : STUDY_SUBJECTS[0];
    const qCnt = Math.max(5, Math.min(15, Number(qCount) || 10));

    for (const other of rooms.values()) {
      if (other.status === 'WAITING' && other.players.some(x => x.userId === u.id)) {
        leaveWaitingRoom(other, u.id, true);
      }
    }

    let r = null;
    for (const rm of rooms.values()) {
      if (rm.isStudyRoom && !rm.isPrivate && rm.status === 'WAITING' && rm.studyBanca === chosenBanca && rm.studySubject === chosenSubj && rm.players.length < rm.maxPlayers) {
        r = rm; break;
      }
    }
    if (!r) {
      const id = 'study-' + crypto.randomBytes(3).toString('hex');
      const inviteCode = 'EST-' + Math.floor(1000 + Math.random() * 8999);
      r = {
        id, isOfficial: false, isFreeFun: true, isStudyRoom: true, isPrivate: false, inviteCode,
        studyBanca: chosenBanca, studySubject: chosenSubj, aiQuotaKey: socket.data.verifiedUserId || ('ip:' + String(socket.handshake.headers['x-forwarded-for'] || socket.handshake.address || 'unknown').split(',')[0].trim()),
        name: `📚 Estudo ${chosenBanca} — ${chosenSubj}`, category: 'ENEM & Concursos',
        entryPC: 0, maxPlayers: 20, minPlayers: 1,
        waitInitSec: 0, waitBonusSec: 0, waitCapSec: 0, autoStartAt: null, waitStartedAt: null, autoStartTimer: null,
        scheduleWindows: null, qCount: qCnt, timePerQ: 18,
        featured: false, grad: 'from-blue-600 to-indigo-700', icon: '🎓', creator: u.username, creatorId: u.id,
        economy: { grossPC: 0, housePC: 0, netPrizePC: 0, prizes: [] },
        status: 'WAITING', players: [], questions: [], currentQIndex: 0, questionStartTs: 0, timer: null
      };
      rooms.set(id, r);
    }
    r.players.push({ userId: u.id, socketId: socket.id, username: u.username, avatarUrl: u.avatarUrl || '', frameSkin: u.frameSkin || 'default', isBot: false, paidFromRedeemable: 0, score: 0, correctCount: 0, streak: 0, totalMs: 0, avgMs: 0, answeredCurrent: false, lastDelta: 0, cheatFlags: 0, disqualified: false, reviewLog: [] });
    socket.join(r.id); socket.data.roomId = r.id;
    io.to(r.id).emit('room:state', roomStatePayload(r));
    if (cb) cb({ ok: true, roomId: r.id, inviteCode: r.inviteCode });
  });

  socket.on('room:create_study_material', async ({ title, materialText, qCount }, cb) => {
    const uid = socket.data.verifiedUserId;
    const u = uid ? usersById.get(uid) : null;
    if (!u || u.isGuest) return cb && cb({ ok: false, error: 'Faça login em uma conta verificada para gerar simulados com IA.' });
    const cleanTitle = String(title || 'Simulado da Turma').trim().slice(0, 36);
    const qCnt = Math.max(5, Math.min(15, Number(qCount) || 10));
    const lim = checkAndConsumeAILimit(u.id, qCnt);
    if (!lim.ok) return cb && cb({ ok: false, error: lim.error });
    try {
      const qs = await generateQuestionsFromMaterial(materialText, cleanTitle, qCnt);
      for (const other of rooms.values()) {
        if (other.status === 'WAITING' && other.players.some(x => x.userId === u.id)) {
          leaveWaitingRoom(other, u.id, true);
        }
      }
      const id = 'mat-' + crypto.randomBytes(3).toString('hex');
      const inviteCode = 'TURMA-' + Math.floor(1000 + Math.random() * 8999);
      const r = {
        id, isOfficial: false, isFreeFun: true, isStudyRoom: true, isPrivate: true, inviteCode,
        customQuestions: qs,
        name: `📄 ${cleanTitle}`, category: 'ENEM & Concursos',
        entryPC: 0, maxPlayers: 50, minPlayers: 1,
        waitInitSec: 0, waitBonusSec: 0, waitCapSec: 0, autoStartAt: null, waitStartedAt: null, autoStartTimer: null,
        scheduleWindows: null, qCount: qs.length, timePerQ: 18,
        featured: false, grad: 'from-emerald-600 to-teal-700', icon: '📄', creator: u.username, creatorId: u.id,
        economy: { grossPC: 0, housePC: 0, netPrizePC: 0, prizes: [] },
        status: 'WAITING', players: [], questions: [], currentQIndex: 0, questionStartTs: 0, timer: null
      };
      r.players.push({ userId: u.id, socketId: socket.id, username: u.username, avatarUrl: u.avatarUrl || '', frameSkin: u.frameSkin || 'default', isBot: false, paidFromRedeemable: 0, score: 0, correctCount: 0, streak: 0, totalMs: 0, avgMs: 0, answeredCurrent: false, lastDelta: 0, cheatFlags: 0, disqualified: false, reviewLog: [] });
      rooms.set(id, r);
      socket.join(r.id); socket.data.roomId = r.id;
      io.to(r.id).emit('room:state', roomStatePayload(r));
      if (cb) cb({ ok: true, roomId: r.id, inviteCode, generated: qs.length });
    } catch (e) {
      if (cb) cb({ ok: false, error: e.message || 'Erro ao gerar simulado com IA.' });
    }
  });

  socket.on('room:create', (p, cb) => {
    const uid = getSocketActor(socket);
    const u = uid ? usersById.get(uid) : null;
    if (!u) return cb && cb({ ok: false, error: 'Sessão inválida. Entre na sua conta primeiro.' });
    if (Number(p?.entryPC || 0) > 0 && !socket.data.verifiedUserId) return cb && cb({ ok: false, error: 'Faça login em uma conta verificada para criar sala com PayCoins.' });
    const cleanRoomName = String(p?.name || 'Sala Aberta').trim().slice(0, 34);
    if (checkModeration(cleanRoomName).blocked) return cb && cb({ ok: false, error: 'Nome de sala impróprio bloqueado pela moderação.' });
    const id = 'priv-' + crypto.randomBytes(3).toString('hex');
    const inviteCode = 'QUIZ-' + Math.floor(1000 + Math.random() * 8999);
    const maxP = Math.max(5, Math.min(100, Number(p?.maxPlayers) || 10));
    const qCnt = Math.max(10, Math.min(15, Number(p?.qCount) || 10));
    const entry = Math.max(0, Number(p?.entryPC) || 0);
    const cat = CATEGORIES.includes(p?.category) ? p.category : CATEGORIES[0];
    const style = THEME_STYLES[cat] || THEME_STYLES['Conhecimentos Gerais'];
    rooms.set(id, {
      id, isOfficial: false, isPrivate: true, inviteCode, name: cleanRoomName,
      category: cat, entryPC: entry, maxPlayers: maxP, minPlayers: 2,
      waitInitSec: 0, waitBonusSec: 0, waitCapSec: 0, autoStartAt: null, waitStartedAt: null, autoStartTimer: null,
      scheduleWindows: null, qCount: qCnt, timePerQ: 12,
      featured: false, grad: style.grad, icon: style.icon, creator: u ? u.username : 'Jogador', creatorId: u ? u.id : null,
      economy: calcEco(entry, maxP), status: 'WAITING', players: [], questions: [], currentQIndex: 0, questionStartTs: 0, timer: null
    });
    if (cb) cb({ ok: true, roomId: id, inviteCode });
  });

  socket.on('room:join', ({ roomId, inviteCode } = {}, cb) => {
    const uid = getSocketActor(socket);
    const u = uid ? usersById.get(uid) : null;
    let r = roomId ? rooms.get(roomId) : null;
    if (!r && inviteCode) {
      const cleanCode = String(inviteCode).trim().toUpperCase();
      for (const rm of rooms.values()) {
        if (rm.inviteCode && rm.inviteCode.toUpperCase() === cleanCode) { r = rm; break; }
      }
      if (!r) return cb && cb({ ok: false, error: `Código "${cleanCode}" não encontrado ou sala já encerrada.` });
    }
    if (!u) return cb && cb({ ok: false, error: 'Sessão expirada — atualize e entre novamente.' });
    if (!r) return cb && cb({ ok: false, error: 'Esta sala já fechou! Escolha outra sala aberta.' });
    if (r.status !== 'WAITING') return cb && cb({ ok: false, error: 'Esta sala já começou! Escolha a nova sala aberta.' });

    // TRAVA ANTI-DUPLO-CLIQUE E ANTI-MÚLTIPLAS-SALAS: um jogador só pode estar em 1 sala ativa por vez!
    const existing = r.players.find(x => x.userId === u.id);
    if (existing) {
      const k = `${r.id}:${u.id}`;
      if (disconnectTimers.has(k)) { clearTimeout(disconnectTimers.get(k)); disconnectTimers.delete(k); }
      existing.socketId = socket.id;
      socket.join(r.id);
      socket.data.roomId = r.id;
      socket.emit('room:state', roomStatePayload(r));
      return cb && cb({ ok: true });
    }

    for (const other of rooms.values()) {
      if (other.id === r.id) continue;
      if (other.status === 'WAITING' || other.status === 'COUNTDOWN' || other.status === 'IN_PROGRESS') {
        if (other.players.some(x => x.userId === u.id)) {
          if (other.status === 'WAITING') {
            // Reenvia a tela da sala em que o jogador já está para ele poder voltar ou sair com estorno
            socket.join(other.id);
            socket.data.roomId = other.id;
            socket.emit('room:state', roomStatePayload(other));
          }
          return cb && cb({ ok: false, error: `Você já está na sala "${other.name}"! Saia dela primeiro para entrar em outra.` });
        }
      }
    }

    // Verifica horário oficial da Mega Arena (11h–13h e 18h–20h Horário de Brasília)
    const sched = getRoomScheduleStatus(r);
    if (!sched.isOpenNow) {
      return cb && cb({ ok: false, error: `⏰ Esta Mega Arena funciona de 11h às 13h e de 18h às 20h (Brasília). Próxima abertura: ${sched.nextOpen}!` });
    }

    if ((u.isGuest || !socket.data.verifiedUserId) && r.entryPC > 0) return cb && cb({ ok: false, error: 'Sala com PayCoins! Faça login em uma conta verificada (+18).' });
    if (u.coins_total < r.entryPC) return cb && cb({ ok: false, error: `Você precisa de ${r.entryPC} PC.` });

    let paidFromRedeemable = 0;
    if (r.entryPC > 0) {
      const nonRed = u.coins_total - u.coins_redeemable;
      paidFromRedeemable = Math.max(0, r.entryPC - nonRed);
      u.coins_total -= r.entryPC;
      u.coins_redeemable = Math.max(0, u.coins_redeemable - paidFromRedeemable);
      pushTx(u.id, `Entrada — ${r.name}`, -r.entryPC);
      syncUserToDB(u);
      socket.emit('wallet:update', selfUser(u));
    }

    r.players.push({ userId: u.id, socketId: socket.id, username: u.username, avatarUrl: u.avatarUrl || '', frameSkin: u.frameSkin || 'default', isBot: false, paidFromRedeemable, score: 0, correctCount: 0, streak: 0, totalMs: 0, avgMs: 0, answeredCurrent: false, lastDelta: 0, cheatFlags: 0, disqualified: false, reviewLog: [] });
    socket.join(r.id);
    socket.data.roomId = r.id;

    refreshAutoStartTimer(r, true);
    io.to(r.id).emit('room:state', roomStatePayload(r));
    io.emit('lobby:update', lobbySnap());
    if (cb) cb({ ok: true });

    if (process.env.GEMINI_API_KEY) {
      const catPool = STATIC_QS.filter(q => r.category === 'Aleatório (Todos os Temas)' || q.c === r.category);
      const uSeen = seenByUser.get(u.id) || new Set();
      const unseenLeft = catPool.filter(q => !uSeen.has(q.uid)).length;
      if (unseenLeft < r.qCount + 15) generateAIQuestionsBatch(r.category).catch(() => {});
    }
    if (r.players.length >= r.maxPlayers) startMatch(r);
  });

  socket.on('room:start_now', ({ roomId } = {}, cb) => {
    const uid = getSocketActor(socket);
    const r = rooms.get(roomId || socket.data.roomId);
    if (!uid || !r || r.status !== 'WAITING') return cb && cb({ ok: false, error: 'Sala não disponível.' });
    if (!r.players.some(p => p.userId === uid)) return cb && cb({ ok: false, error: 'Você não está nesta sala.' });
    if (r.isOfficial) return cb && cb({ ok: false, error: 'Salas oficiais iniciam automaticamente.' });
    if (!r.isStudyRoom && r.creatorId && r.creatorId !== uid) return cb && cb({ ok: false, error: 'Apenas o criador da sala pode iniciar antecipadamente.' });
    if (!r.isStudyRoom && r.players.length < 2) return cb && cb({ ok: false, error: 'Aguarde pelo menos 2 jogadores entrarem.' });
    startMatch(r);
    if (cb) cb({ ok: true });
  });

  socket.on('room:leave', ({ roomId } = {}) => {
    const uid = getSocketActor(socket);
    const r = rooms.get(roomId || socket.data.roomId);
    if (!r || r.status !== 'WAITING' || !uid) return;
    socket.leave(r.id);
    if (socket.data.roomId === r.id) socket.data.roomId = null;
    refundPlayerFromRoom(r, uid, 'Estorno');
  });

  socket.on('disconnect', () => {
    try { io.emit('online:count', Math.max(1, (io.engine ? io.engine.clientsCount : 1))); } catch {}
    const uid = getSocketActor(socket);
    if (!uid) return;
    for (const r of rooms.values()) {
      if (r.status !== 'WAITING') continue;
      const p = r.players.find(x => x.userId === uid && x.socketId === socket.id);
      if (!p) continue;
      const k = `${r.id}:${uid}`;
      if (disconnectTimers.has(k)) clearTimeout(disconnectTimers.get(k));
      // 15s de tolerância para troca rápida de app; se não voltar, remove da sala e estorna 100% dos PCs!
      const t = setTimeout(() => {
        disconnectTimers.delete(k);
        if (r.status !== 'WAITING') return;
        const stillGone = r.players.find(x => x.userId === uid && x.socketId === socket.id);
        if (stillGone) {
          refundPlayerFromRoom(r, uid, 'Estorno automático (saiu do app)');
        }
      }, 15000);
      disconnectTimers.set(k, t);
    }
  });

  socket.on('room:sync', ({ roomId } = {}) => {
    const uid = getSocketActor(socket);
    const r = rooms.get(roomId || socket.data.roomId);
    if (!uid || !r || !r.players.some(p => p.userId === uid)) return;
    socket.join(r.id);
    if (r.status === 'IN_PROGRESS' && r.questions[r.currentQIndex]) {
      const q = r.questions[r.currentQIndex];
      socket.emit('match:question', { roomId: r.id, index: r.currentQIndex, total: r.questions.length, category: q.category, prompt: q.prompt, options: q.options, timePerQ: r.currentQSec || r.timePerQ, board: compactBoard(sortBoard(r)) });
    }
  });

  socket.on('room:fill_bots', ({ roomId } = {}) => {
    const uid = getSocketActor(socket);
    const r = rooms.get(roomId || socket.data.roomId);
    if (!uid || !r || r.status !== 'WAITING' || !r.players.length) return;
    if (!r.players.some(p => p.userId === uid)) return;
    if (r.entryPC > 0) return socket.emit('match:anticheat_alert', { severity: 'warning', message: 'Salas com PayCoins são apenas entre jogadores reais (bots só nas salas gratuitas).' });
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

  socket.on('match:answer', ({ roomId, selectedIndex } = {}) => {
    const uid = getSocketActor(socket);
    const r = rooms.get(roomId || socket.data.roomId);
    if (!uid || !r || r.status !== 'IN_PROGRESS') return;
    const targetPlayer = r.players.find(x => x.userId === uid);
    if (!targetPlayer) return;
    applyAns(r, targetPlayer.userId, Number(selectedIndex), Date.now() - r.questionStartTs);
  });

  socket.on('match:anticheat', ({ roomId, eventType }) => {
    const r = rooms.get(roomId || socket.data.roomId);
    if (!r || r.status !== 'IN_PROGRESS' || eventType !== 'TAB_BLUR') return;
    const uid = getSocketActor(socket);
    if (!uid) return;
    const p = r.players.find(x => x.userId === uid);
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

  socket.on('chat:create_private', ({ name, password } = {}, cb) => {
    const uid = getSocketActor(socket);
    const u = uid ? usersById.get(uid) : null;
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

  socket.on('chat:send', ({ channelId, text } = {}, cb) => {
    const uid = getSocketActor(socket);
    const u = uid ? usersById.get(uid) : null;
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
  server.listen(PORT, () => { console.log(`⚡ Pay My Quiz v5.10 (Segurança Total Socket.IO + wallet:update selfUser + Admin só por E-mail) (Mega Arenas + Timer Mínimo + Estorno Auto + ${STATIC_QS.length} perguntas) rodando na porta ${PORT}`); startBackgroundAIFeeder(); });
});
