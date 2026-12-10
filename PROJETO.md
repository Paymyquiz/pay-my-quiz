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

## Estado atual – v5.8 (10/12/2026)
- Limite diário de 30 questões de IA por usuário + intervalo de 20 s
- Questões das Salas de Estudos salvas no Supabase (`pmq_study_questions`)
- `POST /api/pix/withdraw` desativado (403) até revisão jurídica
- 1.393 perguntas no banco

## Correções URGENTES (revisão do Claude na v5.8)
- [ ] 🔴 **Vazamento de dados**: `GET /api/wallet/:id` devolve o usuário inteiro (passwordHash, cpfHash, e-mail, IP). O ranking mostra o id de todo mundo, então qualquer pessoa consegue puxar os dados de todos. Criar `publicUser(u)` só com campos seguros e usar em **todas** as respostas que enviam usuário.
- [ ] 🟠 **PayCoins grátis**: `POST /api/pix/deposit` adiciona moedas sem pagamento e sem verificar quem pede. Desativar até existir pagamento real.
- [ ] 🟡 **Limite da IA frágil**: fica só na memória (zera a cada reinício) e usa o `userId` enviado pelo navegador. Salvar no Supabase e identificar o usuário pela sessão logada.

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
- **v5.8** – Etapa 1 de segurança (limite de IA, estudos no Supabase, saque pausado). Feito pelo Gemini, revisado e publicado pelo Claude.
- **v5.7** – Salas de Estudos por Banca, Modo Professor (B2B), tempos ajustados.
