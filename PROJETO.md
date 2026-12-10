# PROJETO – Pay My Quiz

> Leia este arquivo inteiro antes de começar qualquer trabalho. Atualize-o quando terminar.

## O que é
Quiz multiplayer ao vivo (salas de 5 a 100 jogadores, 20 temas, PayCoins, chat) com Salas de Estudos por banca e Modo Professor/Cursinho.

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

## Estado atual – v5.9 (10/12/2026)
- `publicUser(u)` e `selfUser(u)` aplicados em todas as rotas de usuário (zero exposição de `passwordHash`, `cpfHash`, `termsAcceptedIp` ou dados privados de terceiros)
- `GET /api/wallet/:id` e `POST /api/daily-bonus` protegidos por sessão (`x-session-token`)
- `POST /api/pix/deposit` e `POST /api/pix/withdraw` desativados (403) até integração real e revisão jurídica
- Limite diário de 30 questões de IA por usuário salvo no Supabase (`pmq_ai_usage`) + sessão verificada no Socket.IO (`verifiedUserId` / IP para visitantes)
- Questões das Salas de Estudos salvas no Supabase (`pmq_study_questions`)
- 1.393+ perguntas no banco

## Correções URGENTES (revisão do Claude na v5.8)
- [x] 🔴 **Vazamento de dados**: `GET /api/wallet/:id` e `POST /api/daily-bonus` corrigidos com `publicUser(u)`/`selfUser(u)` e validação obrigatória de `x-session-token` (nenhuma rota devolve `u` cru).
- [x] 🟠 **PayCoins grátis**: `POST /api/pix/deposit` desativado (403) e botões de recarga pausados na Carteira até existir pagamento real.
- [x] 🟡 **Limite da IA frágil**: persistido no Supabase (`pmq_ai_usage`) e vinculado à sessão logada verificada no servidor (`socket.data.verifiedUserId`, ou IP no banco para visitantes).

## Correções URGENTES (revisão do Claude na v5.9)
- [ ] 🔴 **Socket ainda confia no `userId` que o navegador manda.** No `auth`, se não houver token, o servidor aceita qualquer `userId`. Os ids aparecem no ranking. Com isso, uma pessoa pode se passar por outra e: entrar em sala paga gastando os PayCoins da vítima (`room:join`), responder por ela (`match:answer`), falar no chat em nome dela (`chat:send`), iniciar/sair de salas (`room:start_now`, `room:leave`, `room:fill_bots`).
  - Correção: em **todos** os `socket.on(...)`, descobrir o usuário só por `socket.data.verifiedUserId`. Ignorar o `userId` que vem do navegador. Única exceção: visitante (`isGuest`) sem token pode usar o id de visitante, mas nunca para gastar PayCoins.
  - No `auth`, se vier `userId` sem token válido e esse usuário **não** for visitante, não aceitar.
- [ ] 🔴 **`wallet:update` manda o usuário inteiro** (passwordHash, cpfHash, e-mail, IP) pelo socket (3 lugares: devolução de entrada, prêmio no fim da partida, entrada na sala). Trocar `u` por `selfUser(u)` nos três. Combinado com o item acima, hoje isso ainda deixa vazar dados de outra pessoa.
- [ ] 🟡 **Admin pelo nome de usuário**: `isAdmin` aceita `username === 'CIAROBROUN'`. Deixar só pelo e-mail da sessão (garantir que ninguém consegue criar ou renomear conta com esse nome).

## Próximas tarefas (depois das urgentes)
- [ ] Campos completos nas questões de estudo: banca, matéria, assunto, nível, dificuldade, origem, fonte, status, contador de reportes
- [ ] Botão "Reportar erro" + tela de admin; questão com 3+ reportes sai do sorteio
- [ ] Estudo solo sem cronômetro; salas de estudo em grupo com 60–90 s por questão
- [ ] Caderno de erros, simulado com nota por matéria, contagem regressiva
- [ ] Modo Professor/Cursinho como produto pago (plano mensal)
- [ ] Sair do plano grátis do Render antes de vender

## Problemas conhecidos
- A atualização automática do Render não dispara com push no GitHub. Até o dono reconectar o repositório no Render (Settings → Repository, via conta do GitHub), o deploy é disparado manualmente.

## Histórico
- **v5.9** – Correções urgentes de segurança: `publicUser(u)`/`selfUser(u)` + sessão em `/api/wallet/:id` e `/api/daily-bonus`, `POST /api/pix/deposit` desativado (403), limite diário de IA persistido no Supabase (`pmq_ai_usage`) e validado por sessão no Socket.IO. Feito pelo Gemini a partir do código do GitHub.
- **v5.8** – Etapa 1 de segurança (limite de IA, estudos no Supabase, saque pausado). Feito pelo Gemini, revisado e publicado pelo Claude.
- **v5.7** – Salas de Estudos por Banca, Modo Professor (B2B), tempos ajustados.
