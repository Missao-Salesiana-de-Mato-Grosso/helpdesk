# Spec T41 — Encaminhar chamado para e-mail externo

> Status: implementada (11/12/2026) · Tarefas: T41 (#78, #80, #82) · Depende de: T14 (outbox), T21 (e-mail de entrada), T32 (imagens no texto) · Revisada em: 11/12/2026

## 1. Objetivo

O agente **encaminha** um chamado para até 5 e-mails de fora do helpdesk (fornecedor, prestador, outro setor), com um texto dele e as mensagens do chamado que escolher. Quando o destinatário **responde ao e-mail**, a resposta entra no mesmo chamado como **nota interna** e avisa o responsável. O solicitante não vê nada disso.

Discovery e decisões (Q1 a Q8): `msmt-workspace/docs/discovery/helpdesk-encaminhar-externo.md`.

## 2. Fora de escopo

- **Copiar o externo nas respostas do chamado** (Q3): cada envio para ele é um encaminhamento explícito. Não existe "participante" nem CC permanente.
- **Responder ao externo a partir da resposta dele** com um botão próprio: o agente encaminha de novo para o mesmo endereço, e o e-mail segue no mesmo thread do externo (RN-09).
- **Lista de domínios permitidos** (Q5) e limite por dia.
- **Encaminhar em lote** (vários chamados de uma vez, T35).
- **Login do externo no portal**: ele continua só no e-mail. Se um dia fizer login, segue a T22 como qualquer pessoa e, como solicitante, não vê notas internas.
- **Mudar a regra de chamado fechado** (Q7): a resposta a chamado fechado segue a T21 RN-13.

## 3. Fatos externos que esta spec assume

| Fato                                                                                                                          | Fonte          | Confirmar? |
| ----------------------------------------------------------------------------------------------------------------------------- | -------------- | ---------- |
| Gmail, Outlook e a maioria dos clientes mantêm `In-Reply-To`/`References` ao responder                                        | 📘 RFC 5322    | —          |
| Parte dos clientes (webmails antigos, respostas montadas à mão) perde esses cabeçalhos mas mantém o assunto com `[#n]`        | 💡 T21         | —          |
| O SMTP do Gmail recusa mensagens acima de 25 MB; o teto da outbox (`NOTIFICATIONS_MAX_ATTACHMENT_BYTES`) já fica abaixo disso | 📘 Gmail / T14 | —          |

## 4. Regras de negócio

**Encaminhar**

- **RN-01** — Só **agente, supervisor e admin** encaminham, e só chamados no seu escopo (fora do escopo → 404). Chamado **fechado** não é encaminhado (422 `TICKET_CLOSED`); aberto, pendente e resolvido podem.
- **RN-02** — De **1 a 5 destinatários** por encaminhamento (Q5), e-mails válidos, sem repetição (comparação sem maiúsculas). São recusados (422 `VALIDATION_ERROR`, com o endereço na mensagem):
  - o e-mail da própria caixa (`MAIL_FROM`) e os e-mails de entrada dos grupos (`groups.inbound_email`), para não criar loop;
  - o e-mail do **solicitante** do chamado (para ele, o caminho é a resposta pública);
  - o e-mail de um usuário **inativo**: a resposta dele seria descartada na entrada (T21 RN-09).
- **RN-03** — O agente escreve um **texto** (obrigatório, mesmo editor e sanitização das mensagens, com imagens no texto da T32) e escolhe **mensagens do chamado** para irem junto (zero ou mais; precisam ser do próprio chamado, senão 422). Por padrão vêm marcadas **todas as mensagens públicas**; notas internas só se o agente marcar (#82). Pode anexar **arquivos novos**, com as regras de anexo de sempre.
- **RN-04** — Vão no e-mail: os arquivos novos, os anexos das mensagens escolhidas e as imagens no texto delas. Se a soma passar de `NOTIFICATIONS_MAX_ATTACHMENT_BYTES`, o encaminhamento é **recusado** (422 `VALIDATION_ERROR`: "Os anexos somam X MB; o limite do e-mail é Y MB.") e nada é gravado (Q8). Diferente das notificações comuns, aqui o e-mail nunca sai só com os nomes.
- **RN-05** — O encaminhamento é gravado, na mesma transação, como:
  - **nota interna** do agente (`kind = internal`, `via = portal`) com o texto e os arquivos novos, e com os destinatários em `ticket_messages.forward_to`;
  - evento `forwarded` em `ticket_events` (`data`: `messageId`, `to`, `messageIds` escolhidas);
  - **uma linha na outbox por destinatário**, template `forward` (RN-07).
- **RN-06** — Encaminhar **não** muda status, responsável, `first_response_at` nem SLA, e **não** avisa o solicitante (Q2) nem o grupo.

- **RN-19** (#80, 11/12/2026) — A aba **Nota interna** tem o campo opcional "Enviar também para (e-mails externos)", com as mesmas regras de destinatário (RN-02). Vazio: nota comum (`POST /tickets/:id/messages`). Preenchido: o botão vira "Salvar nota e enviar" e a nota é gravada como encaminhamento (`POST /tickets/:id/forward`, com o texto, os anexos e as imagens da nota, mais todas as mensagens públicas do chamado, com anexos e texto citado — #82). A janela "Encaminhar" continua para quem quer escolher as mensagens (desmarcar ou incluir notas internas).

**E-mail de encaminhamento**

- **RN-07** — Template `forward`:
  - assunto `[#<número>] <assunto do chamado>`, sem prefixo;
  - corpo: o texto do agente, a assinatura dele (T31/T33, congelada como no `reply`), e depois cada mensagem escolhida, em ordem cronológica, com o cabeçalho "Em <data>, <autor> escreveu:", o corpo e, logo abaixo, o texto citado (`quotedHtml`) do e-mail, se houver (#82: a demanda costuma estar nele);
  - rodapé: "Responda a este e-mail para falar com a equipe de suporte. Mantenha o [#<número>] no assunto.";
  - **sem link do portal**, sem link de avaliação (T40) e **sem `Auto-Submitted`**: é uma pessoa escrevendo e esperamos resposta.
- **RN-08** — O destinatário não precisa ser usuário. O encaminhamento **não** cria usuário: ele nasce quando o externo responder (T21, regra atual; Q6).
- **RN-09** — Thread (`threadOf`, T14 RN-17) separado por conversa:
  - e-mail `forward` para X: `References` com os encaminhamentos já enviados a X e as respostas de encaminhamento recebidas no chamado;
  - qualquer outro template: **sem** as refs de encaminhamento (nem as de saída, que já ficam de fora por destinatário, nem as respostas de entrada marcadas como de encaminhamento).
- **RN-10** — Ao enviar o `forward`, a ref `outbound` vai para `email_message_refs` com `forward = true`.

**Resposta do externo**

- **RN-11** — Um e-mail de entrada é **resposta de encaminhamento** quando o chamado é achado (T21 RN-11) e:
  - a ref casada pelo `In-Reply-To`/`References` tem `forward = true`; **ou**
  - o remetente consta no `forward_to` de alguma mensagem daquele chamado e **não** é o solicitante.

  A primeira condição vale mesmo que o remetente seja agente (encaminhar para um colega agente não vira resposta pública ao solicitante). A segunda só vale para quem não é agente.

- **RN-12** — Pela **tag `[#n]`** (sem ref conhecida), além do solicitante e dos agentes (T21), o chamado passa a aceitar **quem consta no `forward_to`** daquele chamado. Os outros remetentes com a mesma tag continuam abrindo chamado novo.
- **RN-13** — A resposta de encaminhamento é gravada como **nota interna** do remetente (`kind = internal`, `via = email`, com `quotedHtml` e anexos como qualquer e-mail), com evento `message_added` e a ref `inbound` com `forward = true`.
- **RN-14** — Se o chamado estiver **`pending`**, ele volta para **`open`** (evento `status_changed` com `reason: forward_reply`), recalculando o SLA como a resposta do solicitante (Q4). `resolved` **não** reabre: a nota entra e o responsável é avisado. Não preenche `first_response_at`.
- **RN-15** — Aviso `forward_reply` ao **responsável**, ou, sem responsável, ao **grupo** (mesma regra do `requester_reply`, T14 RN-08), com o corpo da resposta, os anexos e o link do portal. Com `Auto-Submitted`. **Nunca** vai ao solicitante nem ao próprio externo.
- **RN-16** — Chamado **fechado**: segue a T21 RN-13 (chamado novo ligado ao anterior, com o externo como solicitante) (Q7).
- **RN-17** — Continuam valendo para o externo as regras de entrada da T21: idempotência por `Message-ID`, descarte de auto-respostas, limite por hora, remetente inativo descartado, nunca apagar da caixa.

**Visibilidade**

- **RN-18** — `forward_to` e a marca de resposta de encaminhamento só aparecem para agentes. O solicitante não recebe notas internas (regra existente), e o evento `forwarded` não aparece no histórico dele.

## 5. Contrato da API

### `POST /tickets/:id/forward`

- Papéis: `agente`, `supervisor`, `admin` (solicitante → 403). Fora do escopo → 404.
- Corpo: JSON ou multipart (`@AcceptsAttachments`, igual a `POST /tickets/:id/messages`), validado por `forwardTicketSchema` em `packages/shared`:

```ts
{
  to: string[];          // 1..5 e-mails, normalizados para minúsculas, sem repetição
  bodyHtml: string;      // obrigatório, sanitizado (pode ter <img data-attachment-id>, T32)
  messageIds: string[];  // uuids de mensagens deste chamado; padrão []
  version?: number;      // se vier e estiver desatualizada → 409
}
```

- `201`: `TicketDetail` atualizado (com a nota interna nova).
- Erros: `422 VALIDATION_ERROR` (RN-02, RN-03, RN-04), `422 TICKET_CLOSED`, `403`, `404`, `409` de versão.

### Alterações em respostas existentes

- `TicketDetail.messages[]` ganha, só para agentes:
  - `forwardTo: string[] | null` (nota de encaminhamento);
  - `forwardReply: boolean` (nota que veio de resposta de encaminhamento).
- Evento `forwarded` no histórico do agente: "Fulano encaminhou para a@x.com, b@y.com".

## 6. Dados

Uma migração (`forward_external`):

- `ticket_messages.forward_to text[]`, padrão vazio. Preenchido só na nota de encaminhamento, com os endereços em minúsculas.
- `ticket_messages.forward_reply boolean not null default false`. `true` na nota criada por RN-13.
- `email_message_refs.forward boolean not null default false`.
- Sem índice novo: a busca por `forward_to` é feita entre as mensagens de **um** chamado (índice `ticket_id, created_at` existente).
- `ticket_events`: tipo novo `forwarded` (texto livre; atualizar o comentário do modelo). Continua append-only.

## 7. Configuração

Nenhuma variável nova. Usa `MAIL_FROM`, `NOTIFICATIONS_MAX_ATTACHMENT_BYTES` e `PORTAL_URL`.

## 8. Casos de borda

| Caso                                                                          | Comportamento                                                                                                                        |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Externo responde de outro endereço (alias), mantendo o `In-Reply-To`          | Ref de encaminhamento casa (RN-11): nota interna. O novo endereço vira usuário pela regra da T21                                     |
| Externo responde só com `[#n]`, de um endereço que não recebeu encaminhamento | Chamado novo (T21), como hoje                                                                                                        |
| Externo responde com "responder a todos" e copia o solicitante                | Entra uma vez (idempotência por `Message-ID`). O solicitante recebe o e-mail direto do externo, fora do helpdesk: não há o que fazer |
| O solicitante responde a um e-mail do chamado e o externo está em cópia       | A ref casada não é de encaminhamento e o autor é o solicitante: mensagem pública dele (regra atual)                                  |
| Encaminhar para um colega que é agente                                        | A resposta dele pela ref do encaminhamento é nota interna (RN-11), não resposta pública                                              |
| Mesmo endereço encaminhado duas vezes                                         | Duas notas, dois e-mails; o segundo segue no thread do primeiro (RN-09)                                                              |
| Mensagem escolhida é interna                                                  | Pode ir: o agente decide o que encaminha                                                                                             |
| Mensagem escolhida tem imagem no texto cujo arquivo sumiu do storage          | Comportamento atual da outbox: sai sem a imagem; o envio não falha                                                                   |
| Envio do `forward` falha de vez (`failed`)                                    | Como qualquer notificação (T14 RN-14 e runbook §9). A nota interna fica, e o agente pode encaminhar de novo                          |
| Chamado é fechado depois do encaminhamento e o externo responde               | RN-16: chamado novo ligado                                                                                                           |
| Resposta do externo com `Auto-Submitted` (resposta automática de férias)      | Descartada (T21 RN-08)                                                                                                               |

## 9. Casos de teste

| CT    | Dado                                                               | Quando                                                                                                  | Então                                                                                                                                                                                             | Cobre                      |
| ----- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| CT-01 | Chamado `open` no escopo do agente                                 | `POST /forward` com 2 destinatários, texto e 1 mensagem                                                 | 201; nota interna com `forward_to` dos 2; evento `forwarded`; 2 linhas `forward` na outbox; status, responsável e `first_response_at` iguais; nada ao solicitante                                 | RN-01, RN-05, RN-06        |
| CT-02 | —                                                                  | `to` com 0 ou 6 endereços, ou repetido                                                                  | 422 `VALIDATION_ERROR`                                                                                                                                                                            | RN-02                      |
| CT-03 | —                                                                  | `to` com a própria caixa, o e-mail de entrada de um grupo, o solicitante ou um usuário inativo          | 422 `VALIDATION_ERROR` com o endereço                                                                                                                                                             | RN-02                      |
| CT-04 | `messageIds` com mensagem de outro chamado                         | `POST /forward`                                                                                         | 422; nada gravado                                                                                                                                                                                 | RN-03                      |
| CT-05 | Anexos das mensagens escolhidas + arquivos novos acima do teto     | `POST /forward`                                                                                         | 422 com os tamanhos; nenhuma nota, nenhuma linha na outbox, arquivos novos descartados do storage                                                                                                 | RN-04                      |
| CT-06 | Chamado fechado                                                    | `POST /forward`                                                                                         | 422 `TICKET_CLOSED`                                                                                                                                                                               | RN-01                      |
| CT-07 | Linha `forward` na outbox                                          | `processOutbox()`                                                                                       | Assunto `[#n] assunto`; corpo com texto, assinatura, mensagens escolhidas em ordem e rodapé; anexos; sem link do portal; sem `Auto-Submitted`; ref `outbound` com `forward = true`                | RN-07, RN-10               |
| CT-08 | Encaminhamento já enviado a X e resposta do solicitante no chamado | Novo `forward` a X e novo `reply` ao solicitante saem                                                   | `References` do `forward` só com refs de encaminhamento; `References` do `reply` sem nenhuma ref de encaminhamento                                                                                | RN-09                      |
| CT-09 | `forward` enviado a X; chamado `pending`                           | `.eml` de X com `In-Reply-To` = Message-ID do `forward`                                                 | Nota **interna** de X (`forward_reply = true`, `via = email`); status `open` com `reason: forward_reply`; ref `inbound` com `forward = true`; `forward_reply` ao responsável; nada ao solicitante | RN-11, RN-13, RN-14, RN-15 |
| CT-10 | Como CT-09, chamado `resolved`                                     | Mesmo `.eml`                                                                                            | Nota interna; status continua `resolved`; aviso ao responsável                                                                                                                                    | RN-14                      |
| CT-11 | `forward` enviado a X                                              | `.eml` de X **sem** `In-Reply-To`, assunto com `[#n]`                                                   | Entra no chamado como nota interna                                                                                                                                                                | RN-12                      |
| CT-12 | Nenhum encaminhamento para Y                                       | `.eml` de Y sem `In-Reply-To`, assunto com `[#n]`                                                       | Chamado novo (regra T21)                                                                                                                                                                          | RN-12                      |
| CT-13 | `forward` enviado a um agente                                      | Resposta do agente com `In-Reply-To` do `forward`                                                       | Nota interna, não mensagem pública; nenhum `reply` ao solicitante                                                                                                                                 | RN-11                      |
| CT-14 | `forward` enviado a X; chamado sem responsável                     | Resposta de X                                                                                           | `forward_reply` ao grupo                                                                                                                                                                          | RN-15                      |
| CT-15 | `forward` enviado a X; chamado fechado                             | Resposta de X                                                                                           | Chamado novo ligado ao anterior                                                                                                                                                                   | RN-16                      |
| CT-16 | Chamado com nota de encaminhamento e resposta de encaminhamento    | Solicitante faz `GET /tickets/:id`                                                                      | Nenhuma das duas mensagens, nenhum `forwardTo`/`forwardReply`, nenhum evento `forwarded`                                                                                                          | RN-18                      |
| CT-17 | Matriz de permissões                                               | `POST /tickets/:id/forward` por solicitante, agente fora do escopo, agente, supervisor, admin, pendente | 403, 404, 201, 201, 201, 403                                                                                                                                                                      | RN-01                      |
| CT-18 | Web: tela do agente                                                | Abre "Encaminhar", preenche e envia                                                                     | Modal com destinatários (até 5), texto, mensagens e anexos; erro da API mostrado no modal; nota aparece com "Encaminhado para …"                                                                  | RN-03, §5                  |
| CT-19 | Web: conversa do agente                                            | Chamado com resposta de encaminhamento                                                                  | Nota interna com a marca "Resposta de encaminhamento"                                                                                                                                             | §5                         |

## 10. Decisões tomadas na implementação

- **Status HTTP**: a rota responde **201** (padrão do `@Post`, igual a `POST /tickets/:id/messages`) e os erros de validação são **422** `VALIDATION_ERROR`, como no resto da API; chamado fechado é **422** `TICKET_CLOSED` (`ticketClosed()` existente). A spec dizia 200, 400 e 409.
- **`forward_to`** é `text[]` com padrão vazio (não nulo): é o padrão do Prisma para listas, e "vazio" significa "não é encaminhamento".
- **Remetente que recebeu encaminhamento (RN-11, 2ª condição)**: vale só para quem não é agente. Senão, um agente que recebeu um encaminhamento e depois responde por e-mail a uma notificação comum do chamado teria a resposta transformada em nota interna.
- **Aviso `forward_reply`**: o rodapé diz "Para responder a essa pessoa, use Encaminhar no chamado. Responder a este e-mail grava só uma nota interna." A ref de saída desse aviso também fica com `forward = true` e ele entra no thread da conversa de encaminhamento. Assim, se o agente responder ao aviso por e-mail, a resposta vira nota interna e nunca resposta pública ao solicitante.
- **Agente na conversa de encaminhamento** (resposta pela ref de encaminhamento): grava a nota interna, mas **não** reabre o chamado `pending`.
- **Teto de anexos (RN-04)**: a soma considera os arquivos novos, as imagens novas do texto e todos os anexos das mensagens escolhidas. As imagens da assinatura do agente ficam de fora da conta (são pequenas, até 2 × 200 KB, T33).
- **Os testes e2e** ficam em `apps/api/test/forward.e2e-spec.ts` (CT-01 a CT-16) e na matriz `authorization.e2e-spec.ts` (CT-17). Os `.eml` são montados no próprio teste (helper `eml`), como as variações de cabeçalho da T21, em vez de arquivos em `test/fixtures`.

## 11. Prompt sugerido para a sessão

```text
Leia docs/specs/T41-encaminhar-externo.md. Antes de escrever código, apresente um plano com: arquivos a criar ou alterar, ordem de implementação, e como cada CT vira teste. Aguarde minha aprovação.
```
