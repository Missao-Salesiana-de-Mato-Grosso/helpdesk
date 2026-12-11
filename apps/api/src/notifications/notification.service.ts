import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AttachmentsService, type StoredFile } from '../attachments/attachments.service.js';
import { CategoriesService } from '../categories/categories.service.js';
import { referencedImageIds } from '../common/sanitize-html.js';
import { CompaniesService } from '../companies/companies.service.js';
import type { Env } from '../config/env.js';
import type { Prisma } from '../generated/prisma/client.js';
import { GroupsService } from '../groups/groups.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SatisfactionService } from '../satisfaction/satisfaction.service.js';
import { surveyUrl } from '../satisfaction/survey-token.js';
import { SignatureService } from '../users/signature.service.js';
import { UsersService, type UserContact } from '../users/users.service.js';
import {
  describeFailure,
  isPermanentFailure,
  MAILER,
  type Mailer,
  type OutgoingMail,
} from './mailer.js';
import {
  AUTO_SUBMITTED,
  FORWARD_TEMPLATES,
  NOTIFICATION_TEMPLATES,
  notificationPayload,
  renderNotification,
  type NotificationPayload,
  type NotificationTemplate,
  type PayloadAttachment,
} from './templates.js';

/** O ticket como estava na transação que gerou o evento. */
export interface NotifiedTicket {
  id: string;
  number: number;
  subject: string;
  requesterId: string;
  assigneeId: string | null;
  groupId: string;
  companyId: string | null;
  categoryId: string;
}

export interface NotifiedMessage {
  bodyHtml: string;
  attachments: readonly StoredFile[];
}

/** O que os services de tickets (e a T21) informam; o enqueue decide quem recebe (RN-01 a RN-08). */
export type NotificationEvent =
  | { type: 'ticket_created'; ticket: NotifiedTicket; actorId: string; message: NotifiedMessage }
  | {
      type: 'public_reply';
      ticket: NotifiedTicket;
      actorId: string;
      /**
       * Decide o destino (T21 RN-22): resposta de agente vai ao solicitante; a de qualquer outra
       * pessoa (o solicitante ou um terceiro no thread), ao responsável ou ao grupo.
       */
      authorIsAgent: boolean;
      /** Por onde a mensagem entrou. Só a resposta escrita no portal leva assinatura (T31 RN-08). */
      via: 'portal' | 'email';
      message: NotifiedMessage;
      /** A mesma requisição resolveu o ticket (RN-04): um e-mail só. */
      resolved: boolean;
    }
  | { type: 'resolved'; ticket: NotifiedTicket; actorId: string }
  /** T36 RN-13: a distribuição automática atribuiu o ticket a `ticket.assigneeId`. */
  | { type: 'auto_assigned'; ticket: NotifiedTicket; actorId: string }
  /** T41 RN-05: encaminhamento; um e-mail `forward` por endereço de `to` (não precisam ser usuários). */
  | {
      type: 'forward';
      ticket: NotifiedTicket;
      actorId: string;
      to: readonly string[];
      /** O texto do agente e todos os arquivos que vão junto (novos e das mensagens escolhidas). */
      message: NotifiedMessage;
      forwardedMessages: readonly ForwardedMessage[];
    }
  /** T41 RN-15: resposta de um destinatário de encaminhamento (nota interna). */
  | { type: 'forward_reply'; ticket: NotifiedTicket; actorId: string; message: NotifiedMessage };

/** T41 RN-07: uma mensagem do chamado que vai citada no encaminhamento. */
export interface ForwardedMessage {
  authorName: string;
  createdAt: Date;
  bodyHtml: string;
  /** #82: o texto citado do e-mail (a demanda costuma estar nele). */
  quotedHtml: string | null;
}

export interface OutboxResult {
  sent: number;
  failed: number;
  retried: number;
}

interface Recipient {
  email: string;
  name: string;
  /** Faz login no portal: recebe o link (RN-07). */
  portal: boolean;
}

/** Uma entrega planejada antes dos filtros da RN-06. */
interface Planned {
  template: NotificationTemplate;
  to: Recipient;
  /** `true` só na confirmação ao solicitante, que vai mesmo se ele causou o evento. */
  includeActor: boolean;
  userId: string | null;
  active: boolean;
}

type GroupTarget = NonNullable<Awaited<ReturnType<GroupsService['notificationTarget']>>>;

/** Linha da outbox que este ciclo reservou. */
type OutboxRow = Prisma.NotificationGetPayload<{
  select: {
    id: true;
    ticketId: true;
    toEmail: true;
    template: true;
    payload: true;
    attempts: true;
    emailMessageId: true;
  };
}>;

/** Por quanto tempo uma linha reservada fica fora do alcance de outro ciclo (ou réplica). */
const LEASE_MS = 5 * 60_000;
const MAX_REFERENCES = 10;

const isTemplate = (value: string): value is NotificationTemplate =>
  (NOTIFICATION_TEMPLATES as readonly string[]).includes(value);

/** Endereço de `Nome <email>` (ou o texto todo), em minúsculas. */
export function mailboxAddress(value: string): string {
  return (/<([^>]+)>/.exec(value)?.[1] ?? value).trim().toLowerCase();
}

/**
 * Notificações por e-mail (spec T14): `enqueue` grava na outbox dentro da transação do evento;
 * `processOutbox` (cron de 1 min) entrega com retry. Nunca loga corpo, payload nem anexos.
 */
@Injectable()
export class NotificationService {
  private readonly logger = new Logger(NotificationService.name);
  private readonly from: string;
  private readonly ownAddress: string;
  private readonly portalUrl: string;
  private readonly messageIdDomain: string;
  private readonly batchSize: number;
  private readonly maxAttempts: number;
  private readonly maxAttachmentBytes: number;
  private readonly forwardDate: Intl.DateTimeFormat;

  constructor(
    private readonly prisma: PrismaService,
    private readonly users: UsersService,
    private readonly groups: GroupsService,
    private readonly companies: CompaniesService,
    private readonly categories: CategoriesService,
    private readonly attachments: AttachmentsService,
    private readonly signatures: SignatureService,
    private readonly satisfaction: SatisfactionService,
    @Inject(MAILER) private readonly mailer: Mailer,
    config: ConfigService<Env, true>,
  ) {
    this.from = config.get('MAIL_FROM', { infer: true });
    this.ownAddress = mailboxAddress(this.from);
    this.portalUrl = config.get('PORTAL_URL', { infer: true });
    this.messageIdDomain = config.get('MAIL_MESSAGE_ID_DOMAIN', { infer: true });
    this.batchSize = config.get('NOTIFICATIONS_BATCH_SIZE', { infer: true });
    this.maxAttempts = config.get('NOTIFICATIONS_MAX_ATTEMPTS', { infer: true });
    this.maxAttachmentBytes = config.get('NOTIFICATIONS_MAX_ATTACHMENT_BYTES', { infer: true });
    this.forwardDate = new Intl.DateTimeFormat('pt-BR', {
      dateStyle: 'short',
      timeStyle: 'short',
      timeZone: config.get('BUSINESS_TIMEZONE', { infer: true }),
    });
  }

  /** T41 RN-02: o endereço da própria caixa (`MAIL_FROM`), em minúsculas. */
  get mailboxAddress(): string {
    return this.ownAddress;
  }

  /** T41 RN-04: teto dos anexos de um e-mail; o encaminhamento acima dele é recusado. */
  get attachmentLimitBytes(): number {
    return this.maxAttachmentBytes;
  }

  /** RN-09: chamado dentro da transação que grava o ticket ou a mensagem. Não envia nada. */
  async enqueue(tx: Prisma.TransactionClient, event: NotificationEvent): Promise<void> {
    const { ticket } = event;
    const group = await this.groups.notificationTarget(ticket.groupId);
    const planned = await this.plan(event, group);
    const recipients = this.filter(planned, event.actorId);
    // T40: antes do `return` abaixo — uma resolução sem e-mail também invalida o link anterior.
    const surveyToken = await this.surveyLink(tx, event, recipients);
    if (recipients.length === 0) return;

    const [contacts, companies, categories] = await Promise.all([
      this.users.contactsByIds([ticket.requesterId, event.actorId]),
      ticket.companyId ? this.companies.namesByIds([ticket.companyId]) : Promise.resolve([]),
      this.categories.namesByIds([ticket.categoryId]),
    ]);
    const nameOf = (id: string) => contacts.find((c) => c.id === id)?.name ?? '';
    const message = 'message' in event ? event.message : null;
    // T31 RN-09: a assinatura do autor é congelada aqui, como o resto do payload.
    // T41 RN-07: o encaminhamento também leva a assinatura de quem encaminhou.
    const signed =
      (event.type === 'public_reply' &&
        event.via === 'portal' &&
        recipients.some(({ template }) => template === 'reply')) ||
      event.type === 'forward';
    const signatureHtml = signed ? await this.signatures.signatureOf(event.actorId) : null;
    // T33 RN-11: as imagens da assinatura também ficam congeladas.
    const signatureImages = signatureHtml
      ? await this.signatures.imagesIn(event.actorId, signatureHtml)
      : [];
    const forwardedMessages =
      event.type === 'forward'
        ? event.forwardedMessages.map((m) => ({
            header: `Em ${this.forwardDate.format(m.createdAt)}, ${m.authorName} escreveu:`,
            bodyHtml: m.bodyHtml,
            quotedHtml: m.quotedHtml,
          }))
        : null;

    await tx.notification.createMany({
      data: recipients.map(({ template, to, userId }) => {
        const payload: NotificationPayload = {
          ticketId: ticket.id,
          ticketNumber: ticket.number,
          ticketSubject: ticket.subject,
          recipientName: to.name,
          portalUrl: to.portal ? `${this.portalUrl}/tickets/${ticket.id}` : null,
          authorName: nameOf(event.actorId),
          bodyHtml: message?.bodyHtml ?? null,
          attachments: (message?.attachments ?? []).map((a) => ({
            filename: a.filename,
            storageKey: a.storageKey,
            mimeType: a.mimeType,
            sizeBytes: a.sizeBytes,
            // T32 RN-19: a imagem do texto é achada no corpo pelo id do anexo.
            ...(a.inlineId ? { id: a.inlineId, inline: true } : {}),
          })),
          resolved: event.type === 'public_reply' && event.resolved,
          groupName: group?.name ?? null,
          requesterName: nameOf(ticket.requesterId),
          companyName: companies[0]?.name ?? null,
          categoryName: categories[0]?.name ?? null,
          ...(signedTemplate(template) && signatureHtml ? { signatureHtml } : {}),
          ...(signedTemplate(template) && signatureImages.length > 0 ? { signatureImages } : {}),
          ...(template === 'forward' && forwardedMessages ? { forwardedMessages } : {}),
          // T40 RN-06: o link de avaliação só no e-mail do solicitante.
          ...(surveyToken && userId === ticket.requesterId
            ? {
                csatUrl: surveyUrl(this.portalUrl, surveyToken),
                csatDays: this.satisfaction.linkDays,
              }
            : {}),
        };
        return {
          ticketId: ticket.id,
          toEmail: to.email,
          template,
          payload,
          // RN-11: gerado agora, para um reenvio usar o mesmo Message-ID.
          emailMessageId: `<tk-${ticket.id}-${randomUUID()}@${this.messageIdDomain}>`,
        };
      }),
    });
  }

  /**
   * T40 RN-01 a RN-04: a resolução que manda e-mail ao solicitante gera um link novo de avaliação
   * (na transação do evento); a que não manda só invalida o anterior. Devolve o token, ou `null`.
   */
  private async surveyLink(
    tx: Prisma.TransactionClient,
    event: NotificationEvent,
    recipients: readonly Planned[],
  ): Promise<string | null> {
    const resolving =
      event.type === 'resolved' || (event.type === 'public_reply' && event.resolved);
    if (!resolving) return null;
    const { ticket } = event;
    const toRequester = recipients.some(
      ({ template, userId }) =>
        userId === ticket.requesterId && (template === 'resolved' || template === 'reply'),
    );
    if (!toRequester) {
      await this.satisfaction.revokeLink(tx, ticket.id);
      return null;
    }
    return this.satisfaction.issueLink(tx, ticket.id);
  }

  /** RN-01 a RN-04 e RN-08: quem recebe o quê, antes dos filtros. */
  private async plan(event: NotificationEvent, group: GroupTarget | null): Promise<Planned[]> {
    const { ticket } = event;
    const requester = async (template: NotificationTemplate, includeActor = false) =>
      (await this.users.contactsByIds([ticket.requesterId])).map((user) =>
        userPlanned(template, user, includeActor),
      );

    switch (event.type) {
      case 'ticket_created':
        return [
          ...(await requester('ticket_created', true)),
          ...(await this.groupPlanned('ticket_created_group', group)),
        ];
      case 'public_reply':
        // Agente que responde o chamado que ele mesmo abriu fala como solicitante.
        if (event.authorIsAgent && event.actorId !== ticket.requesterId) return requester('reply');
        if (ticket.assigneeId) {
          return (await this.users.contactsByIds([ticket.assigneeId])).map((user) =>
            userPlanned('requester_reply', user, false),
          );
        }
        return this.groupPlanned('requester_reply', group);
      case 'forward':
        // T41 RN-08: endereços soltos, sem portal; o externo vira usuário só quando responder.
        return event.to.map((email) => ({
          template: 'forward' as const,
          to: { email, name: '', portal: false },
          includeActor: true,
          userId: null,
          active: true,
        }));
      case 'forward_reply':
        // T41 RN-15: ao responsável ou ao grupo; nunca ao solicitante.
        if (ticket.assigneeId) {
          return (await this.users.contactsByIds([ticket.assigneeId])).map((user) =>
            userPlanned('forward_reply', user, false),
          );
        }
        return this.groupPlanned('forward_reply', group);
      case 'auto_assigned':
        if (!ticket.assigneeId) return [];
        return (await this.users.contactsByIds([ticket.assigneeId])).map((user) =>
          userPlanned('ticket_assigned', user, false),
        );
      default: // resolved
        return requester('resolved');
    }
  }

  /** RN-08: o e-mail do grupo (se não for a própria caixa) ou cada agente ativo. */
  private async groupPlanned(
    template: NotificationTemplate,
    group: GroupTarget | null,
  ): Promise<Planned[]> {
    if (!group) return [];
    if (group.email && mailboxAddress(group.email) !== this.ownAddress) {
      return [
        {
          template,
          to: { email: group.email, name: group.name, portal: true },
          includeActor: false,
          userId: null,
          active: true,
        },
      ];
    }
    const members = await this.users.contactsByIds(group.memberIds);
    return members.map((user) => userPlanned(template, user, false));
  }

  /** RN-06: sem o ator, sem inativos, sem a própria caixa e sem endereço repetido. */
  private filter(planned: Planned[], actorId: string): Planned[] {
    const seen = new Set<string>();
    return planned.filter((item) => {
      const address = item.to.email.toLowerCase();
      if (!item.active || address === this.ownAddress || seen.has(address)) return false;
      if (!item.includeActor && item.userId === actorId) return false;
      seen.add(address);
      return true;
    });
  }

  /** RN-12 a RN-15. O cron chama a cada minuto; os testes chamam direto. */
  async processOutbox(now = new Date()): Promise<OutboxResult> {
    const rows = await this.claim(now);
    const result: OutboxResult = { sent: 0, failed: 0, retried: 0 };
    for (const row of rows) {
      const outcome = await this.deliver(row, now);
      result[outcome] += 1;
    }
    return result;
  }

  /**
   * Reserva o lote com `FOR UPDATE SKIP LOCKED` e empurra o `send_after` (lease): outra réplica
   * não pega as mesmas linhas, e se esta cair no meio, elas voltam depois do lease.
   */
  private async claim(now: Date): Promise<OutboxRow[]> {
    const lease = new Date(now.getTime() + LEASE_MS);
    const claimed = await this.prisma.$queryRaw<{ id: string }[]>`
      UPDATE notifications SET send_after = ${lease}
      WHERE id IN (
        SELECT id FROM notifications
        WHERE status = 'pending' AND send_after <= ${now}
        ORDER BY created_at, id
        LIMIT ${this.batchSize}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING id`;
    if (claimed.length === 0) return [];
    return this.prisma.notification.findMany({
      where: { id: { in: claimed.map((row) => row.id) } },
      select: {
        id: true,
        ticketId: true,
        toEmail: true,
        template: true,
        payload: true,
        attempts: true,
        emailMessageId: true,
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
  }

  private async deliver(row: OutboxRow, now: Date): Promise<keyof OutboxResult> {
    try {
      const mail = await this.compose(row);
      await this.mailer.send(mail);
    } catch (error) {
      return this.recordFailure(row, error, now);
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.notification.update({
        where: { id: row.id },
        data: { status: 'sent', sentAt: new Date(), lastError: null },
      });
      if (row.ticketId && row.emailMessageId) {
        // Um reenvio depois de queda (RN-11) já pode ter gravado a mesma referência.
        await tx.emailMessageRef.createMany({
          data: {
            messageId: row.emailMessageId,
            ticketId: row.ticketId,
            direction: 'outbound',
            // T41 RN-10: quem responder a este e-mail fala na conversa de encaminhamento.
            forward: isTemplate(row.template) && FORWARD_TEMPLATES.has(row.template),
          },
          skipDuplicates: true,
        });
      }
    });
    this.logger.log(`Notificação ${row.id} (${row.template}) enviada`);
    return 'sent';
  }

  private async recordFailure(
    row: OutboxRow,
    error: unknown,
    now: Date,
  ): Promise<keyof OutboxResult> {
    const attempts = row.attempts + 1;
    const giveUp = isPermanentFailure(error) || attempts >= this.maxAttempts;
    const lastError = describeFailure(error);
    await this.prisma.notification.update({
      where: { id: row.id },
      data: giveUp
        ? { status: 'failed', attempts, lastError }
        : {
            attempts,
            lastError,
            // 1, 2, 4, 8, 16 min (RN-14).
            sendAfter: new Date(now.getTime() + 2 ** (attempts - 1) * 60_000),
          },
    });
    const code = lastError.split(' ', 1)[0];
    this.logger.warn(
      `Notificação ${row.id} (${row.template}) falhou na tentativa ${attempts}: ${code}${giveUp ? ' — desistindo' : ''}`,
    );
    return giveUp ? 'failed' : 'retried';
  }

  /** RN-16 a RN-19: assunto, cabeçalhos de thread, corpo e anexos. */
  private async compose(row: OutboxRow): Promise<OutgoingMail> {
    if (!isTemplate(row.template)) throw new Error(`Template desconhecido: ${row.template}`);
    const payload = notificationPayload.parse(row.payload);
    const messageId = row.emailMessageId ?? `<n-${row.id}@${this.messageIdDomain}>`;

    const references = row.ticketId
      ? await this.threadOf(
          row.ticketId,
          row.toEmail,
          messageId,
          FORWARD_TEMPLATES.has(row.template),
        )
      : [];

    const files = await this.openAttachments(row.id, payload);
    const rendered = renderNotification(
      row.template,
      payload,
      files.attached,
      files.inlineCids,
      files.signatureCids,
    );

    return {
      from: this.from,
      replyTo: this.from,
      to: row.toEmail,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      messageId,
      ...(references.length > 0 ? { inReplyTo: references.at(-1), references } : {}),
      headers: {
        ...(payload.ticketNumber !== null
          ? { 'X-Helpdesk-Ticket': String(payload.ticketNumber) }
          : {}),
        ...(AUTO_SUBMITTED[row.template] ? { 'Auto-Submitted': 'auto-generated' } : {}),
      },
      attachments: files.attachments,
    };
  }

  /**
   * RN-17: o thread deste destinatário, do mais antigo para o mais novo — os e-mails recebidos
   * no ticket (T21) e os que ele mesmo já recebeu. Avisos a outras pessoas (ao grupo, por exemplo)
   * ficam de fora: ele nunca os viu. T41 RN-09: a conversa de encaminhamento (`forward`) e a do
   * solicitante não se misturam.
   */
  private async threadOf(
    ticketId: string,
    toEmail: string,
    own: string,
    forward: boolean,
  ): Promise<string[]> {
    const templates = [...FORWARD_TEMPLATES];
    const [inbound, outbound] = await Promise.all([
      this.prisma.emailMessageRef.findMany({
        where: { ticketId, direction: 'inbound', forward },
        select: { messageId: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
        take: MAX_REFERENCES,
      }),
      this.prisma.notification.findMany({
        where: {
          ticketId,
          status: 'sent',
          toEmail: { equals: toEmail, mode: 'insensitive' },
          emailMessageId: { not: own },
          template: forward ? { in: templates } : { notIn: templates },
        },
        select: { emailMessageId: true, sentAt: true },
        orderBy: { sentAt: 'desc' },
        take: MAX_REFERENCES,
      }),
    ]);
    const entries = [
      ...inbound.map((ref) => ({ id: ref.messageId, at: ref.createdAt.getTime() })),
      ...outbound.flatMap((n) =>
        n.emailMessageId ? [{ id: n.emailMessageId, at: n.sentAt?.getTime() ?? 0 }] : [],
      ),
    ];
    return entries
      .toSorted((a, b) => a.at - b.at)
      .slice(-MAX_REFERENCES)
      .map((entry) => entry.id);
  }

  /**
   * RN-19, T32 RN-17/RN-18 e T33 RN-12: as imagens da assinatura, depois as imagens do texto que
   * o corpo referencia (as duas embutidas por `cid`), depois os anexos comuns. Cada grupo só vai
   * se couber no que sobra do teto.
   */
  private async openAttachments(
    id: string,
    payload: NotificationPayload,
  ): Promise<{
    attachments: OutgoingMail['attachments'];
    attached: boolean;
    inlineCids: Map<string, string> | null;
    signatureCids: Map<string, string> | null;
  }> {
    // T41 RN-04: as imagens das mensagens citadas no encaminhamento também são embutidas.
    const referenced = new Set(
      [
        payload.bodyHtml ?? '',
        ...(payload.forwardedMessages ?? []).flatMap((m) => [m.bodyHtml, m.quotedHtml ?? '']),
      ].flatMap((html) => referencedImageIds(html)),
    );
    const inline = payload.attachments.filter(
      (a) => a.inline === true && a.id !== undefined && referenced.has(a.id),
    );
    const regular = payload.attachments.filter((a) => a.inline !== true);
    const signature = payload.signatureHtml ? (payload.signatureImages ?? []) : [];

    let remaining = this.maxAttachmentBytes;
    const take = async (
      list: PayloadAttachment[],
      cidOf?: (a: PayloadAttachment) => string,
    ): Promise<OutgoingMail['attachments'] | null> => {
      if (list.length === 0) return [];
      if (bytes(list) > remaining) return null;
      const opened = await this.openAll(id, list, cidOf);
      if (opened) remaining -= bytes(list);
      return opened;
    };

    const signatureCidOf = (a: PayloadAttachment) => `sig-${a.id}@${this.messageIdDomain}`;
    const inlineCidOf = (a: PayloadAttachment) => `${a.id}@${this.messageIdDomain}`;
    const signed = await take(signature, signatureCidOf);
    const embedded = await take(inline, inlineCidOf);
    const files = await take(regular);

    return {
      attachments: [...(signed ?? []), ...(embedded ?? []), ...(files ?? [])],
      attached: files !== null,
      inlineCids: embedded ? new Map(inline.map((a) => [a.id!, inlineCidOf(a)])) : null,
      signatureCids: signed ? new Map(signature.map((a) => [a.id, signatureCidOf(a)])) : null,
    };
  }

  /** Abre todos os arquivos do storage ou nenhum (`null`, com o que já abriu fechado). */
  private async openAll(
    id: string,
    list: PayloadAttachment[],
    cidOf?: (a: PayloadAttachment) => string,
  ): Promise<OutgoingMail['attachments'] | null> {
    const opened: OutgoingMail['attachments'] = [];
    try {
      for (const a of list) {
        const content = await this.attachments.open(a.storageKey);
        opened.push({
          filename: a.filename,
          contentType: a.mimeType,
          content,
          ...(cidOf ? { cid: cidOf(a) } : {}),
        });
      }
      return opened;
    } catch {
      for (const a of opened) a.content.destroy();
      this.logger.error(`Notificação ${id}: anexo indisponível no storage; enviando só os nomes`);
      return null;
    }
  }
}

/** T31 RN-08 e T41 RN-07: os templates que levam a assinatura de quem escreveu. */
const signedTemplate = (template: NotificationTemplate) =>
  template === 'reply' || template === 'forward';

const bytes = (list: PayloadAttachment[]) => list.reduce((sum, a) => sum + a.sizeBytes, 0);

function userPlanned(
  template: NotificationTemplate,
  user: UserContact,
  includeActor: boolean,
): Planned {
  return {
    template,
    to: { email: user.email, name: user.name, portal: !user.isExternal },
    includeActor,
    userId: user.id,
    active: user.active,
  };
}
