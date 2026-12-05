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

const RAKE_PCT = Number(process.env.PLATFORM_RAKE_PCT || 10);

const STATIC_QS = [
  { uid:'CG1', c:'Conhecimentos Gerais', p:'Qual é o maior oceano da Terra em extensão?', o:['Oceano Pacífico','Oceano Atlântico','Oceano Índico','Oceano Ártico'], a:0, e:'O Pacífico cobre cerca de 165 milhões de km².' },
  { uid:'CG2', c:'Conhecimentos Gerais', p:'Qual elemento químico possui o símbolo "Au"?', o:['Ouro','Prata','Alumínio','Argônio'], a:0, e:'"Au" vem do latim Aurum (ouro).' },
  { uid:'CG3', c:'Conhecimentos Gerais', p:'Quantos estados compõem a Região Nordeste do Brasil?', o:['9 estados','7 estados','8 estados','10 estados'], a:0, e:'São 9: AL, BA, CE, MA, PB, PE, PI, RN e SE.' },
  { uid:'TI1', c:'Tecnologia & IA', p:'Qual protocolo permite comunicação bidirecional em tempo real na web?', o:['WebSocket','FTP','SMTP','POP3'], a:0, e:'WebSockets mantêm conexão persistente full-duplex.' },
  { uid:'TI2', c:'Tecnologia & IA', p:'Qual porta TCP padrão é usada pelo protocolo HTTPS?', o:['443','80','22','5432'], a:0, e:'HTTPS usa a porta 443 com TLS.' },
  { uid:'TI3', c:'Tecnologia & IA', p:'Qual banco em memória é usado para placares e timers em tempo real?', o:['Redis','SQLite','Access','Parquet'], a:0, e:'Redis opera em RAM com latência sub-milissegundo.' },
  { uid:'CP1', c:'Cultura Pop & Games', p:'Qual jogo é o mais vendido da história (+300 milhões de cópias)?', o:['Minecraft','GTA V','The Witcher 3','Super Mario Bros.'], a:0, e:'Minecraft lidera o ranking histórico mundial.' },
  { uid:'CP2', c:'Cultura Pop & Games', p:'Em "O Senhor dos Anéis", qual o nome da espada de Aragorn?', o:['Andúril','Ferroada','Glamdring','Orcrist'], a:0, e:'Andúril foi reforjada dos fragmentos de Narsil.' },
  { uid:'CP3', c:'Cultura Pop & Games', p:'De que metal fictício é feito o escudo do Capitão América?', o:['Vibranium','Adamantium','Uru','Mithril'], a:0, e:'Feito de Vibranium de Wakanda.' },
  { uid:'EC1', c:'ENEM & Concursos', p:'Na redação do ENEM, qual a nota máxima de cada uma das 5 competências?', o:['200 pontos','100 pontos','250 pontos','150 pontos'], a:0, e:'5 competências × 200 pts = 1.000 pontos.' },
  { uid:'EC2', c:'ENEM & Concursos', p:'Qual princípio vincula o gestor público a fazer só o que a lei autoriza?', o:['Legalidade','Eficiência','Publicidade','Impessoalidade'], a:0, e:'A legalidade estrita rege a Administração Pública.' },
  { uid:'EC3', c:'ENEM & Concursos', p:'Qual bioma brasileiro é a savana mais biodiversa do mundo?', o:['Cerrado','Caatinga','Pampa','Pantanal'], a:0, e:'O Cerrado concentra nascentes das maiores bacias.' },
  { uid:'FN1', c:'Finanças & Negócios', p:'Qual é a taxa básica de juros da economia brasileira?', o:['Selic','IPCA','IGP-M','TR'], a:0, e:'A Selic é definida pelo Copom/Banco Central.' },
  { uid:'FN2', c:'Finanças & Negócios', p:'Qual índice mede a inflação oficial usada nas metas do Brasil?', o:['IPCA','CDI','PIB','IBOV'], a:0, e:'O IPCA é calculado mensalmente pelo IBGE.' },
  { uid:'FN3', c:'Finanças & Negócios', p:'O que significa a sigla FGC no mercado financeiro?', o:['Fundo Garantidor de Créditos','Fundo Geral de Câmbio','Federação de Gestão','Fundo de Garantia Comercial'], a:0, e:'O FGC protege depósitos e CDBs até o teto legal.' },
  { uid:'EF1', c:'Esportes & Futebol', p:'Quantas Copas do Mundo a Seleção Brasileira masculina venceu?', o:['5 títulos','4 títulos','6 títulos','3 títulos'], a:0, e:'1958, 1962, 1970, 1994 e 2002.' },
  { uid:'EF2', c:'Esportes & Futebol', p:'Quantos jogadores de cada time ficam em quadra no basquete?', o:['5 jogadores','6 jogadores','7 jogadores','4 jogadores'], a:0, e:'Cada equipe joga com 5 atletas em quadra.' },
  { uid:'EF3', c:'Esportes & Futebol', p:'Qual piloto brasileiro foi tricampeão mundial de Fórmula 1?', o:['Ayrton Senna','Emerson Fittipaldi','Rubens Barrichello','Felipe Massa'], a:0, e:'Senna venceu em 1988, 1990 e 1991.' },
  { uid:'HG1', c:'História & Geografia', p:'Em que ano ocorreu a Proclamação da República no Brasil?', o:['1889','1822','1888','1891'], a:0, e:'Proclamada em 15 de novembro de 1889.' },
  { uid:'HG2', c:'História & Geografia', p:'Qual é o menor país do mundo em área territorial?', o:['Vaticano','Mônaco','San Marino','Liechtenstein'], a:0, e:'A Cidade do Vaticano tem ~0,44 km².' },
  { uid:'HG3', c:'História & Geografia', p:'Qual estado brasileiro faz divisa com o maior número de estados?', o:['Bahia','Minas Gerais','Goiás','Mato Grosso'], a:0, e:'A Bahia faz fronteira com 8 estados.' },
  { uid:'PL1', c:'Português & Literatura', p:'Quem escreveu o clássico regionalista "Vidas Secas"?', o:['Graciliano Ramos','Machado de Assis','Jorge Amado','José de Alencar'], a:0, e:'Publicado em 1938 por Graciliano Ramos.' },
  { uid:'PL2', c:'Português & Literatura', p:'Qual o plural correto de "guarda-chuva"?', o:['Guarda-chuvas','Guardas-chuvas','Guardas-chuva','Guarda-chuva'], a:0, e:'Verbo + substantivo: só o segundo vai ao plural.' },
  { uid:'PL3', c:'Português & Literatura', p:'Em qual palavra o "x" tem exatamente som de "z"?', o:['Exame','Enxada','Texto','Táxi'], a:0, e:'Em "exame", o x entre vogais soa como /z/.' },
  { uid:'SC1', c:'Saúde & Corpo Humano', p:'Qual órgão humano é responsável por produzir insulina?', o:['Pâncreas','Fígado','Rim','Baço'], a:0, e:'As ilhotas de Langerhans no pâncreas produzem insulina.' },
  { uid:'SC2', c:'Saúde & Corpo Humano', p:'Qual é o maior osso do esqueleto humano?', o:['Fêmur','Tíbia','Úmero','Rádio'], a:0, e:'O fêmur (coxa) é o osso mais longo do corpo.' },
  { uid:'SC3', c:'Saúde & Corpo Humano', p:'Quantas câmaras possui o coração humano?', o:['4 câmaras','2 câmaras','3 câmaras','6 câmaras'], a:0, e:'Dois átrios e dois ventrículos.' },
  { uid:'DC1', c:'Direito & Cidadania', p:'Qual o prazo legal de arrependimento para compras online no Brasil?', o:['7 dias corridos','3 dias úteis','15 dias corridos','30 dias corridos'], a:0, e:'Art. 49 do Código de Defesa do Consumidor.' },
  { uid:'DC2', c:'Direito & Cidadania', p:'Qual remédio constitucional protege a liberdade de locomoção?', o:['Habeas Corpus','Mandado de Segurança','Habeas Data','Ação Popular'], a:0, e:'Garante o direito de ir e vir contra ilegalidade.' },
  { uid:'DC3', c:'Direito & Cidadania', p:'Qual lei regula a proteção de dados pessoais (LGPD) no Brasil?', o:['Lei 13.709/2018','Lei 8.078/1990','Lei 8.112/1990','Lei 9.394/1996'], a:0, e:'A LGPD entrou em vigor para proteger dados pessoais.' },
  { uid:'LM1', c:'Lógica & Matemática', p:'Qual é o único número primo que também é par?', o:['2','4','0','6'], a:0, e:'2 só é divisível por 1 e por ele mesmo.' },
  { uid:'LM2', c:'Lógica & Matemática', p:'Qual a soma dos ângulos internos de qualquer triângulo plano?', o:['180°','90°','360°','270°'], a:0, e:'Sempre 180 graus na geometria euclidiana.' },
  { uid:'LM3', c:'Lógica & Matemática', p:'Qual o próximo termo da sequência de Fibonacci: 1, 1, 2, 3, 5, 8, 13, ...?', o:['21','19','20','24'], a:0, e:'8 + 13 = 21.' },
  { uid:'CN1', c:'Ciência & Natureza', p:'Qual gás compõe cerca de 78% da atmosfera terrestre?', o:['Nitrogênio','Oxigênio','Gás Carbônico','Argônio'], a:0, e:'~78% nitrogênio e ~21% oxigênio.' },
  { uid:'CN2', c:'Ciência & Natureza', p:'Qual é a velocidade aproximada da luz no vácuo?', o:['300.000 km/s','150.000 km/s','30.000 km/s','1.000.000 km/s'], a:0, e:'Exatamente 299.792.458 m/s.' },
  { uid:'CN3', c:'Ciência & Natureza', p:'Qual tipo sanguíneo é o doador universal de hemácias?', o:['O negativo (O-)','AB positivo (AB+)','A positivo (A+)','B negativo (B-)'], a:0, e:'O- não tem antígenos A, B nem fator Rh.' }
];

const CATEGORIES = Array.from(new Set(STATIC_QS.map(q => q.c)));

const ROOM_TEMPLATES = [
  { id:'rm-duel', name:'Duelo Popular 1v1', category:'Conhecimentos Gerais', entryPC:10, bonusPC:0, maxPlayers:2, payoutModel:'wta', timePerQ:9, qCount:5 },
  { id:'rm-gerais', name:'Arena Conhecimento — Gerais', category:'Conhecimentos Gerais', entryPC:30, bonusPC:0, maxPlayers:6, payoutModel:'top3', timePerQ:9, qCount:5 },
  { id:'rm-pop', name:'Mesa Geek & Games', category:'Cultura Pop & Games', entryPC:20, bonusPC:0, maxPlayers:4, payoutModel:'top2', timePerQ:9, qCount:5 },
  { id:'rm-enem', name:'Arena ENEM & Concursos', category:'ENEM & Concursos', entryPC:20, bonusPC:0, maxPlayers:6, payoutModel:'top3', timePerQ:10, qCount:5 },
  { id:'rm-fin', name:'Liga Finanças & Negócios', category:'Finanças & Negócios', entryPC:30, bonusPC:0, maxPlayers:6, payoutModel:'top3', timePerQ:10, qCount:5 },
  { id:'rm-esp', name:'Copa Esportes & Futebol', category:'Esportes & Futebol', entryPC:20, bonusPC:0, maxPlayers:8, payoutModel:'top3', timePerQ:8, qCount:5 },
  { id:'rm-tech', name:'Desafio Tech & IA', category:'Tecnologia & IA', entryPC:50, bonusPC:0, maxPlayers:8, payoutModel:'top3', timePerQ:10, qCount:5 },
  { id:'rm-hist', name:'Mestres da História', category:'História & Geografia', entryPC:30, bonusPC:0, maxPlayers:6, payoutModel:'top3', timePerQ:10, qCount:5 },
  { id:'rm-port', name:'Português & Literatura', category:'Português & Literatura', entryPC:20, bonusPC:0, maxPlayers:4, payoutModel:'top2', timePerQ:9, qCount:5 },
  { id:'rm-saude', name:'Saúde & Corpo Humano', category:'Saúde & Corpo Humano', entryPC:30, bonusPC:0, maxPlayers:6, payoutModel:'top3', timePerQ:10, qCount:5 },
  { id:'rm-dir', name:'Direito & Cidadania', category:'Direito & Cidadania', entryPC:50, bonusPC:0, maxPlayers:6, payoutModel:'top3', timePerQ:10, qCount:5 },
  { id:'rm-log', name:'Lógica & Matemática', category:'Lógica & Matemática', entryPC:50, bonusPC:0, maxPlayers:10, payoutModel:'top3', timePerQ:10, qCount:5 },
  { id:'rm-sci', name:'Torneio Ciência Pro', category:'Ciência & Natureza', entryPC:100, bonusPC:0, maxPlayers:10, payoutModel:'top3', timePerQ:10, qCount:5 },
  { id:'rm-free', name:'Sala Estudo Gratuita', category:'Conhecimentos Gerais', entryPC:0, bonusPC:20, maxPlayers:2, payoutModel:'wta', timePerQ:12, qCount:5 }
];

const usersByName = new Map();
const usersById = new Map();
const ledgerByUser = new Map();
const seenByUser = new Map();
const rooms = new Map();

function shuffle(arr) {
  const c = [...arr];
  for (let i = c.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [c[i], c[j]] = [c[j], c[i]];
  }
  return c;
}

function genDynamicQ(category) {
  const uid = 'DYN-' + Date.now().toString(36).toUpperCase() + '-' + Math.floor(100 + Math.random() * 899);
  if (category === 'Tecnologia & IA') {
    const exp = 4 + Math.floor(Math.random() * 8);
    const val = Math.pow(2, exp);
    return { uid, c: category, p: `Quantos valores distintos cabem em ${exp} bits (2^${exp})?`, o: [String(val), String(val/2), String(val*2), String(val+16)], a: 0, e: `2 elevado a ${exp} = ${val}.` };
  }
  if (category === 'Finanças & Negócios') {
    const cap = (2 + Math.floor(Math.random() * 15)) * 100;
    const rate = [5, 10, 15, 20][Math.floor(Math.random() * 4)];
    const tot = cap + Math.round((cap * rate) / 100);
    return { uid, c: category, p: `R$ ${cap},00 com rendimento simples de ${rate}% resulta em quanto?`, o: [`R$ ${tot},00`, `R$ ${tot+50},00`, `R$ ${tot-20},00`, `R$ ${cap+rate},00`], a: 0, e: `${rate}% de ${cap} = ${(cap*rate)/100}; total R$ ${tot},00.` };
  }
  if (category === 'Ciência & Natureza' || category === 'Saúde & Corpo Humano') {
    const cel = 10 + Math.floor(Math.random() * 80);
    const k = cel + 273;
    return { uid, c: category, p: `A temperatura de ${cel} °C equivale aproximadamente a quantos Kelvin?`, o: [`${k} K`, `${k-20} K`, `${k+15} K`, `${cel+100} K`], a: 0, e: `${cel} + 273 ≈ ${k} K.` };
  }
  const a = 2 + Math.floor(Math.random() * 12);
  const r = 3 + Math.floor(Math.random() * 9);
  const seq = [a, a + r, a + r * 2, a + r * 3];
  const next = a + r * 4;
  return { uid, c: category, p: `[Anti-Decoreba] Próximo termo da sequência: ${seq.join(', ')}, ...?`, o: [String(next), String(next+r), String(next-2), String(next+4)], a: 0, e: `Razão +${r}: ${seq[3]} + ${r} = ${next}.` };
}

function pickQuestions(category, count, userIds) {
  const seen = new Set();
  userIds.forEach(id => { const s = seenByUser.get(id); if (s) s.forEach(q => seen.add(q)); });
  const unseen = shuffle(STATIC_QS.filter(q => q.c === category && !seen.has(q.uid)));
  const chosen = unseen.slice(0, Math.max(0, count - 1));
  while (chosen.length < count) chosen.push(genDynamicQ(category));
  chosen.forEach(q => {
    if (!q.uid.startsWith('DYN-')) userIds.forEach(id => { if (seenByUser.has(id)) seenByUser.get(id).add(q.uid); });
  });
  return shuffle(chosen).map(item => {
    const opts = shuffle(item.o.map((t, i) => ({ t, ok: i === item.a })));
    return { uid: item.uid, category: item.c, prompt: item.p, options: opts.map(x => x.t), correctIndex: opts.findIndex(x => x.ok), explanation: item.e };
  });
}

function calcEco(entryPC, maxPlayers, model, bonusPC = 0) {
  if (entryPC === 0) return { grossPC: 0, housePC: 0, netPrizePC: bonusPC, prizes: [{ pos: 1, pc: bonusPC }] };
  const grossPC = entryPC * maxPlayers;
  const housePC = Math.round(grossPC * (RAKE_PCT / 100));
  const netPrizePC = grossPC - housePC;
  const weights = (maxPlayers <= 2 || model === 'wta') ? [1] : (model === 'top2' || maxPlayers <= 3) ? [0.7, 0.3] : [0.6, 0.25, 0.15];
  return { grossPC, housePC, netPrizePC, prizes: weights.map((w, i) => ({ pos: i + 1, pc: Math.round(netPrizePC * w) })) };
}

function makeRoom(tpl) {
  return { ...tpl, economy: calcEco(tpl.entryPC, tpl.maxPlayers, tpl.payoutModel, tpl.bonusPC || 0), status: 'WAITING', players: [], questions: [], currentQIndex: 0, questionStartTs: 0, timer: null };
}
ROOM_TEMPLATES.forEach(t => rooms.set(t.id, makeRoom(t)));

function lobbySnap() {
  return Array.from(rooms.values()).map(r => ({
    id: r.id, name: r.name, category: r.category, entryPC: r.entryPC, maxPlayers: r.maxPlayers,
    currentPlayers: r.players.length, timePerQ: r.timePerQ, status: r.status, economy: r.economy
  }));
}

function pushTx(userId, desc, amount_pc) {
  if (!ledgerByUser.has(userId)) ledgerByUser.set(userId, []);
  ledgerByUser.get(userId).unshift({ desc, amount_pc, at: new Date().toISOString() });
}

function sortBoard(room) {
  return [...room.players].sort((a, b) => (b.score - a.score) || (b.correctCount - a.correctCount) || ((a.avgMs || 99999) - (b.avgMs || 99999)))
    .map((p, i) => ({ pos: i + 1, userId: p.userId, username: p.username, score: p.score, correctCount: p.correctCount, avgMs: p.avgMs, answeredCurrent: p.answeredCurrent, lastDelta: p.lastDelta, disqualified: p.disqualified }));
}

function startMatch(room) {
  room.status = 'COUNTDOWN';
  io.emit('lobby:update', lobbySnap());
  room.questions = pickQuestions(room.category, room.qCount, room.players.map(p => p.userId));
  io.to(room.id).emit('match:countdown', { message: `Sala fechada (${room.players.length}/${room.maxPlayers})! Começando em 3s...` });
  setTimeout(() => {
    room.status = 'IN_PROGRESS';
    room.currentQIndex = 0;
    io.emit('lobby:update', lobbySnap());
    sendQ(room);
  }, 3000);
}

function sendQ(room) {
  if (room.timer) clearTimeout(room.timer);
  const q = room.questions[room.currentQIndex];
  if (!q) return finishMatch(room);
  room.questionStartTs = Date.now();
  room.players.forEach(p => { p.answeredCurrent = false; p.lastDelta = 0; });
  io.to(room.id).emit('match:question', { roomId: room.id, index: room.currentQIndex, total: room.questions.length, category: q.category, prompt: q.prompt, options: q.options, timePerQ: room.timePerQ, players: sortBoard(room) });

  room.players.filter(p => p.isBot).forEach(bot => {
    const d = Math.floor(1700 + Math.random() * ((room.timePerQ - 2.2) * 1000));
    setTimeout(() => {
      if (room.status !== 'IN_PROGRESS' || room.questions[room.currentQIndex] !== q) return;
      const chosen = Math.random() < 0.72 ? q.correctIndex : (q.correctIndex + 1) % 4;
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
  io.to(room.id).emit('match:board_update', sortBoard(room));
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
  io.to(room.id).emit('match:reveal', { correctIndex: q.correctIndex, explanation: q.explanation, players: sortBoard(room) });
  room.timer = setTimeout(() => {
    room.currentQIndex++;
    if (room.currentQIndex < room.questions.length) sendQ(room);
    else finishMatch(room);
  }, 3200);
}

function finishMatch(room) {
  if (room.timer) clearTimeout(room.timer);
  const ranking = sortBoard(room);
  ranking.forEach(row => {
    const p = room.players.find(x => x.userId === row.userId);
    const slot = room.economy.prizes.find(pr => pr.pos === row.pos);
    const wonPC = (!p.disqualified && slot) ? slot.pc : 0;
    row.wonPC = wonPC;
    if (!p.isBot) {
      const u = usersById.get(p.userId);
      if (u) {
        u.matches_played++;
        if (row.pos === 1 && !p.disqualified) u.wins++;
        if (wonPC > 0) {
          u.coins_total += wonPC;
          if (room.entryPC > 0) u.coins_redeemable += wonPC;
          pushTx(u.id, `Prêmio ${row.pos}º — ${room.name}`, wonPC);
        }
        io.to(p.socketId).emit('wallet:update', u);
      }
      io.to(p.socketId).emit('match:finished', { roomName: room.name, ranking, myPos: row.pos, wonPC, disqualified: p.disqualified, reviewLog: p.reviewLog });
    }
  });
  io.in(room.id).socketsLeave(room.id);
  rooms.set(room.id, makeRoom({ id: room.id, name: room.name, category: room.category, entryPC: room.entryPC, bonusPC: room.bonusPC, maxPlayers: room.maxPlayers, payoutModel: room.payoutModel, timePerQ: room.timePerQ, qCount: room.qCount }));
  io.emit('lobby:update', lobbySnap());
}

app.post('/api/login', (req, res) => {
  const name = String(req.body?.username || '').trim().slice(0, 24);
  if (!name) return res.status(400).json({ error: 'Informe um apelido.' });
  const key = name.toLowerCase();
  let u = usersByName.get(key);
  if (!u) {
    u = { id: crypto.randomUUID(), username: name, coins_total: 500, coins_redeemable: 0, wins: 0, matches_played: 0 };
    usersByName.set(key, u); usersById.set(u.id, u); seenByUser.set(u.id, new Set());
    pushTx(u.id, 'Bônus Inicial de Teste', 500);
  }
  res.json({ user: u, ledger: ledgerByUser.get(u.id) || [], categories: CATEGORIES, rooms: lobbySnap() });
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
  pushTx(u.id, `Recarga Pix Teste (+${pc} PC)`, pc);
  res.json({ user: u, ledger: ledgerByUser.get(u.id) || [] });
});

app.post('/api/pix/withdraw', (req, res) => {
  const u = usersById.get(req.body?.userId);
  const pc = Number(req.body?.amountPC || 0);
  const cpf = String(req.body?.cpf || '').replace(/\D/g, '');
  if (!u) return res.status(404).json({ error: 'Usuário não encontrado.' });
  if (cpf.length !== 11) return res.status(400).json({ error: 'Informe um CPF válido com 11 números.' });
  if (pc < 100 || u.coins_redeemable < pc) return res.status(400).json({ error: 'Mínimo 100 PC resgatáveis (ganhos em partidas).' });
  u.coins_total -= pc; u.coins_redeemable -= pc;
  pushTx(u.id, `Resgate Pix (${req.body.pixKey})`, -pc);
  res.json({ transfer: { amountBRL: pc / 10 }, user: u, ledger: ledgerByUser.get(u.id) || [] });
});

app.get('/api/leaderboard', (req, res) => {
  res.json(Array.from(usersById.values()).sort((a, b) => b.wins - a.wins || b.coins_redeemable - a.coins_redeemable).slice(0, 20));
});

io.on('connection', socket => {
  socket.on('auth', ({ userId }) => {
    socket.data.userId = userId;
    socket.emit('lobby:update', lobbySnap());
  });
  socket.on('room:create', (p, cb) => {
    const id = 'rm-' + crypto.randomBytes(3).toString('hex');
    const maxP = Math.max(2, Math.min(20, Number(p?.maxPlayers) || 4));
    const entry = Math.max(0, Number(p?.entryPC) || 10);
    rooms.set(id, makeRoom({ id, name: String(p?.name || 'Sala dos Amigos').slice(0, 32), category: p?.category || CATEGORIES[0], entryPC: entry, bonusPC: entry === 0 ? 20 : 0, maxPlayers: maxP, payoutModel: maxP <= 2 ? 'wta' : maxP <= 4 ? 'top2' : 'top3', timePerQ: 9, qCount: 5 }));
    io.emit('lobby:update', lobbySnap());
    if (cb) cb({ ok: true, roomId: id });
  });
  socket.on('room:join', ({ roomId }, cb) => {
    const u = usersById.get(socket.data.userId);
    const r = rooms.get(roomId);
    if (!u || !r) return cb && cb({ ok: false, error: 'Sala indisponível.' });
    if (r.status !== 'WAITING') return cb && cb({ ok: false, error: 'Partida já começou.' });
    if (r.players.some(x => x.userId === u.id)) { socket.join(r.id); return cb && cb({ ok: true }); }
    if (u.coins_total < r.entryPC) return cb && cb({ ok: false, error: `Precisa de ${r.entryPC} PC.` });
    if (r.entryPC > 0) {
      const nonRed = u.coins_total - u.coins_redeemable;
      const fromRed = Math.max(0, r.entryPC - nonRed);
      u.coins_total -= r.entryPC; u.coins_redeemable = Math.max(0, u.coins_redeemable - fromRed);
      pushTx(u.id, `Entrada — ${r.name}`, -r.entryPC);
      socket.emit('wallet:update', u);
    }
    r.players.push({ userId: u.id, socketId: socket.id, username: u.username, isBot: false, score: 0, correctCount: 0, streak: 0, totalMs: 0, avgMs: 0, answeredCurrent: false, lastDelta: 0, cheatFlags: 0, disqualified: false, reviewLog: [] });
    socket.join(r.id); socket.data.roomId = r.id;
    io.to(r.id).emit('room:state', { roomId: r.id, name: r.name, maxPlayers: r.maxPlayers, entryPC: r.entryPC, status: r.status, players: r.players });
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
    if (u && r.entryPC > 0) { u.coins_total += r.entryPC; pushTx(u.id, `Estorno — ${r.name}`, r.entryPC); socket.emit('wallet:update', u); }
    io.to(r.id).emit('room:state', { roomId: r.id, name: r.name, maxPlayers: r.maxPlayers, entryPC: r.entryPC, status: r.status, players: r.players });
    io.emit('lobby:update', lobbySnap());
  });
  socket.on('room:fill_bots', ({ roomId }) => {
    const r = rooms.get(roomId || socket.data.roomId);
    if (!r || r.status !== 'WAITING' || !r.players.length) return;
    const names = ['Lucas_CE','MarinaDev','RafaelQuiz','Bia_Nerd','ThiagoBR','CamilaPro','Diego_RJ','Fernanda88','GabrielX'];
    let i = 0;
    while (r.players.length < r.maxPlayers) {
      r.players.push({ userId: 'bot-' + crypto.randomBytes(2).toString('hex'), socketId: null, username: names[i++ % names.length] + ' (Bot)', isBot: true, score: 0, correctCount: 0, streak: 0, totalMs: 0, avgMs: 0, answeredCurrent: false, lastDelta: 0, cheatFlags: 0, disqualified: false, reviewLog: [] });
    }
    io.emit('lobby:update', lobbySnap());
    startMatch(r);
  });
  socket.on('match:answer', ({ roomId, selectedIndex }) => {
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
    if (p.cheatFlags === 1) { p.score = Math.max(0, p.score - 200); socket.emit('match:anticheat_alert', { severity: 'warning', message: 'ANTI-COLA: Troca de aba (-200 pts). Na próxima, prêmio bloqueado.' }); }
    else { p.disqualified = true; socket.emit('match:anticheat_alert', { severity: 'danger', message: 'ANTI-COLA: 2ª infração! Prêmio em PayCoins retido.' }); }
    io.to(r.id).emit('match:board_update', sortBoard(r));
  });
});

const PORT = Number(process.env.PORT || 3000);
server.listen(PORT, () => console.log('Pay My Quiz online na porta', PORT));
