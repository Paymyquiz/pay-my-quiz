# PROJETO – Pay My Quiz

> Leia este arquivo inteiro antes de começar qualquer trabalho. Atualize-o quando terminar.

## O que é
Quiz multiplayer ao vivo de **entretenimento** (salas de 5 a 100 jogadores, 20 temas, PayCoins, chat).

> **Decisão do dono (10/12/2026):** estudo para concursos fica **só no Passa CE** (app separado, sem PayCoins). O Pay My Quiz é só jogo/entretenimento.

- No ar: https://pay-my-quiz.onrender.com
- Código: este repositório (Paymyquiz/pay-my-quiz), deploy no Render (serviço `pay-my-quiz`)
- Banco: Supabase (PostgreSQL)
- Dono: Ciaro (decide tudo; trabalha pelo tablet)

## Papéis
| Quem | Papel |
|---|---|
| **Gemini** | Desenvolvedor principal do Pay My Quiz. |
| **Claude** | Revisor do Pay My Quiz (segurança, bugs, custo, lei). Desenvolvedor do Passa CE. |
| **ChatGPT** | Segunda opinião. Não mexe no código. |

## Como trabalhar
1. **Sempre partir dos arquivos que estão no GitHub** (`server.js` na raiz e `public/index.html`). Nunca de uma versão antiga guardada na conversa: isso apaga correções feitas por outro.
2. Entregar os arquivos **completos**, com o número da nova versão e um changelog.
3. O Claude revisa antes de ir para o ar e sobe no GitHub/Render.
4. Ao terminar, atualizar a seção "Estado atual" e marcar as tarefas abaixo.

## Regras que não mudam
1. **Nenhuma chave ou senha no código.** Tudo em variável de ambiente no Render (`GEMINI_API_KEY`, `DATABASE_URL`...).
2. **Nunca enviar ao navegador dados sensíveis de usuários**: `passwordHash`, `cpfHash`, `cpfMasked`, e-mail ou IP de outras pessoas.
3. **PayCoins são moeda interna.** Nada de comprar com dinheiro e trocar por dinheiro/Pix/prêmio sem parecer de advogado (Lei 14.790/2023). Saque Pix está desativado.
4. Questões geradas por IA são **salvas no banco e reaproveitadas**; não gerar de novo a cada partida.
5. Não copiar comentários ou questões de concorrentes (Qconcursos, Tec, Gran, Estratégia).

## Estado atual – v5.10 (10/12/2026)
- Socket.IO blindado: `getSocketActor(socket)` aceita apenas sessão verificada por token (`verifiedUserId`) ou visitante (`isGuest` sem gastar PayCoins); todos os eventos ignoram `userId` vindo do navegador
- `wallet:update` corrigido nos 3 pontos para enviar `selfUser(u)` (zero vazamento de `passwordHash`/`cpfHash`/IP)
- Permissão de admin restrita exclusivamente ao e-mail da sessão verificada (`ADMIN_EMAILS`), sem aceitar por `username`
- `publicUser(u)` e `selfUser(u)` aplicados em todas as rotas de usuário (zero exposição de `passwordHash`, `cpfHash`, `termsAcceptedIp` ou dados privados de terceiros)
- `GET /api/wallet/:id` e `POST /api/daily-bonus` protegidos por sessão (`x-session-token`)
- `POST /api/pix/deposit` e `POST /api/pix/withdraw` desativados (403) até integração real e revisão jurídica
- Limite diário de 30 questões de IA por usuário salvo no Supabase (`pmq_ai_usage`) + sessão verificada no Socket.IO (`verifiedUserId` / IP para visitantes)
- 1.393+ perguntas no banco

## Correções URGENTES (revisão do Claude na v5.8)
- [x] 🔴 **Vazamento de dados**: `GET /api/wallet/:id` e `POST /api/daily-bonus` corrigidos com `publicUser(u)`/`selfUser(u)` e validação obrigatória de `x-session-token` (nenhuma rota devolve `u` cru).
- [x] 🟠 **PayCoins grátis**: `POST /api/pix/deposit` desativado (403) e botões de recarga pausados na Carteira até existir pagamento real.
- [x] 🟡 **Limite da IA frágil**: persistido no Supabase (`pmq_ai_usage`) e vinculado à sessão logada verificada no servidor (`socket.data.verifiedUserId`, ou IP no banco para visitantes).

## Correções URGENTES (revisão do Claude na v5.9)
- [x] 🔴 **Socket ainda confia no `userId` que o navegador manda.** No `auth`, se não houver token, o servidor aceita qualquer `userId`. Os ids aparecem no ranking. Com isso, uma pessoa pode se passar por outra e: entrar em sala paga gastando os PayCoins da vítima (`room:join`), responder por ela (`match:answer`), falar no chat em nome dela (`chat:send`), iniciar/sair de salas (`room:start_now`, `room:leave`, `room:fill_bots`).
  - Correção: em **todos** os `socket.on(...)`, descobrir o usuário só por `socket.data.verifiedUserId`. Ignorar o `userId` que vem do navegador. Única exceção: visitante (`isGuest`) sem token pode usar o id de visitante, mas nunca para gastar PayCoins.
  - No `auth`, se vier `userId` sem token válido e esse usuário **não** for visitante, não aceitar.
- [x] 🔴 **`wallet:update` manda o usuário inteiro** (passwordHash, cpfHash, e-mail, IP) pelo socket (3 lugares: devolução de entrada, prêmio no fim da partida, entrada na sala). Trocar `u` por `selfUser(u)` nos três. Combinado com o item acima, hoje isso ainda deixa vazar dados de outra pessoa.
- [x] 🟡 **Admin pelo nome de usuário**: `isAdmin` aceita `username === 'CIAROBROUN'`. Deixar só pelo e-mail da sessão (garantir que ninguém consegue criar ou renomear conta com esse nome).

## PRÓXIMA TAREFA – v5.11: retirar a parte de Estudos (decisão do dono)
Motivo: misturar estudo para concurso com PayCoins (moeda/prêmio) confunde o produto e aumenta o risco jurídico. Estudo vai só para o Passa CE.

Retirar do **servidor** (`server.js`):
- [ ] Evento `room:play_study_banca` (Salas de Estudos por Banca)
- [ ] Evento `room:create_study_material` (Simulado da Turma / Apostila IA / Modo Professor)
- [ ] `STUDY_BANCAS`, `STUDY_SUBJECTS`, `STUDY_BANK_QS`, `pickStudyQuestions`, `generateStudyBancaQuestions`, `generateQuestionsFromMaterial`, `saveStudyQuestionToDB`
- [ ] Os ramos `room.studyBanca` / `isStudyRoom` em `startMatch` e nas regras de `room:start_now`
- [ ] Carregamento de `pmq_study_questions` no `initSupabaseDB`
- [ ] **NÃO apagar a tabela `pmq_study_questions` no Supabase** (apagar dados não tem volta). Só parar de usar.
- [ ] Manter `checkAndConsumeAILimit` e `pmq_ai_usage` se ainda forem usados pela geração de perguntas do quiz normal; se não forem, deixar a função mas sem chamadas.

Retirar da **tela** (`public/index.html`):
- [ ] Card/menu "Salas de Estudos por Banca & Apostila IA", "Sala de Estudos por Banca", "Simulado da Turma" e os botões/formulários que chamam `room:play_study_banca` e `room:create_study_material`
- [ ] Qualquer texto de divulgação sobre "modo estudo", "Modo Professor", "cursinho"
- [ ] (Opcional) um aviso pequeno no lobby: "Quer estudar para concurso do Ceará? Conheça o Passa CE" com link https://passa-ce.onrender.com

Manter:
- [ ] O tema de quiz "ENEM & Concursos" continua como tema de **entretenimento** (perguntas de conhecimentos gerais), igual aos outros 19 temas. Só mudar se o dono pedir.

Conferir antes de entregar:
- [ ] `node --check server.js` sem erro
- [ ] Nenhuma referência sobrando a `study`/`Study`/`STUDY_` que quebre (procure no arquivo)
- [ ] Partidas normais, salas privadas, Mega Arenas, chat e carteira continuam funcionando

## Próximas tarefas (depois da v5.11)
- [ ] Botão "Reportar erro" em pergunta + tela de admin; pergunta com 3+ reportes sai do sorteio
- [ ] Sair do plano grátis do Render antes de divulgar

## Problemas conhecidos
- A atualização automática do Render não dispara com push no GitHub. Até o dono reconectar o repositório no Render (Settings → Repository, via conta do GitHub), o deploy é disparado manualmente.

## Histórico
- **v5.10** – Correções urgentes da revisão v5.9: Socket.IO blindado via `getSocketActor(socket)` (ignora `userId` do navegador e bloqueia contas registradas sem token), `wallet:update` migrado para `selfUser(u)` nos 3 pontos e verificação de admin restrita ao e-mail da sessão. Feito pelo Gemini a partir dos arquivos do GitHub.
- **v5.9** – Correções urgentes de segurança: `publicUser(u)`/`selfUser(u)` + sessão em `/api/wallet/:id` e `/api/daily-bonus`, `POST /api/pix/deposit` desativado (403), limite diário de IA persistido no Supabase (`pmq_ai_usage`) e validado por sessão no Socket.IO. Feito pelo Gemini a partir do código do GitHub.
- **v5.8** – Etapa 1 de segurança (limite de IA, estudos no Supabase, saque pausado). Feito pelo Gemini, revisado e publicado pelo Claude.
- **v5.7** – Salas de Estudos por Banca, Modo Professor (B2B), tempos ajustados.
