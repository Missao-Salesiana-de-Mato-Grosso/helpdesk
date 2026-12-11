import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  ApiErrorCode,
  type BulkUpdateFailure,
  type BulkUpdateResult,
  type BulkUpdateTicketsInput,
  type BulkUpdateTicketsResponse,
  type CreateMessageInput,
  type CreateTicketData,
  type ForwardTicketData,
  type ListTicketsQuery,
  type TicketCounters,
  type TicketDetail,
  type TicketListResponse,
  type TicketMatch,
  type TicketStatus,
  type TicketView,
  type UpdateTicketInput,
} from '@helpdesk/shared';
import {
  AttachmentsService,
  type AttachmentRecord,
  type IncomingFile,
  type IncomingInlineImage,
  type StoredFile,
} from '../attachments/attachments.service.js';
import type { IncomingUpload } from '../attachments/upload.js';
import { StorageObjectNotFoundError } from '../attachments/storage/storage-driver.js';
import { ApiException } from '../common/api-exception.js';
import {
  htmlHasContent,
  referencedImageIds,
  sanitizeHtml,
  type InlineImageResolver,
} from '../common/sanitize-html.js';
import { CategoriesService } from '../categories/categories.service.js';
import { CompaniesService } from '../companies/companies.service.js';
import { GroupsService } from '../groups/groups.service.js';
import { NotificationService, type NotifiedTicket } from '../notifications/notification.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import { SatisfactionService } from '../satisfaction/satisfaction.service.js';
import { SlaService, type SlaFields } from '../sla/sla.service.js';
import { SYSTEM_USER_EMAIL } from '../users/system-user.js';
import { UsersService } from '../users/users.service.js';
import { isAgent, seesAllTickets, type ScopeUser } from './ticket-scope.js';
import { attachmentWords, searchFilter, textSearchTerm } from './ticket-search.js';
import { planStatusChange, ticketClosed, versionConflict } from './ticket-status.js';
import { toTicketDetail, toTicketSummary } from './tickets.mapper.js';
import {
  TicketEventsRepository,
  TicketsRepository,
  type LockedTicket,
  type NewEvent,
  type TicketDetailRow,
  type TicketChanges,
  type Tx,
} from './tickets.repository.js';

/**
 * Quem age sobre os tickets: o usuário da requisição (`CurrentUser` satisfaz) ou, na T21,
 * o ator do sistema (`system@helpdesk.local`).
 */
export interface TicketActor extends ScopeUser {
  companyId: string | null;
}

/** Eventos de domínio emitidos depois do commit. A T14 (notificações) os assina. */
export const TicketDomainEvent = {
  created: 'ticket.created',
  updated: 'ticket.updated',
  statusChanged: 'ticket.status_changed',
  assigned: 'ticket.assigned',
  messageAdded: 'ticket.message_added',
} as const;

export interface TicketCreatedEvent {
  ticketId: string;
  number: number;
  actorId: string;
  requesterId: string;
  source: 'portal' | 'agent' | 'email';
}

export interface TicketUpdatedEvent {
  ticketId: string;
  actorId: string;
  /** Tipos dos `ticket_events` gravados (ex.: `priority_changed`). */
  changes: string[];
}

export interface TicketStatusChangedEvent {
  ticketId: string;
  actorId: string;
  from: TicketStatus;
  to: TicketStatus;
  reason?: StatusReason;
}

export interface TicketAssignedEvent {
  ticketId: string;
  actorId: string;
  from: string | null;
  to: string | null;
}

export interface TicketMessageAddedEvent {
  ticketId: string;
  messageId: string;
  kind: 'public' | 'internal';
  authorId: string;
  authorIsRequester: boolean;
}

type PendingEmit = { name: string; payload: object };

/** Remetente de um e-mail (T21), já resolvido para um usuário. */
export interface EmailAuthor {
  id: string;
  roles: readonly string[];
  companyId: string | null;
}

/**
 * Gravações do módulo de e-mail na transação do ticket (linha em `inbound_emails`, ref do
 * `Message-ID`), antes das notificações: assim o e-mail e o ticket nascem juntos ou não nascem.
 */
export type EmailWrite = (tx: Tx, ticket: { id: string; number: number }) => Promise<void>;

/**
 * T21 RN-15: o remetente pode responder a um ticket fora do escopo dele (um agente de outro
 * grupo, um colega em cópia). As entradas de e-mail leem e travam com escopo total; o autor da
 * mensagem continua sendo o remetente.
 */
const EMAIL_SCOPE: ScopeUser = { id: 'inbound-email', roles: ['admin'], groupIds: [] };
const AUTO_CLOSE_SCOPE: ScopeUser = { id: 'auto-close', roles: ['admin'], groupIds: [] };
/** Tickets fechados por ciclo da rotina; o resto fica para o ciclo seguinte. */
const AUTO_CLOSE_BATCH = 200;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Por que o status mudou sem um agente escolher: o solicitante respondeu ou a rotina da T27. */
type StatusReason = 'requester_reply' | 'auto_close' | 'forward_reply';

const toRoles = (roles: readonly string[]) => roles.filter(isKnownRole);

const AGENT_DEFAULT_STATUSES: TicketStatus[] = ['open', 'pending'];
const OPEN_STATUSES: TicketStatus[] = ['open', 'pending'];

const notFound = () =>
  new ApiException(HttpStatus.NOT_FOUND, ApiErrorCode.NOT_FOUND, 'Ticket não encontrado.');
const forbidden = (message: string) =>
  new ApiException(HttpStatus.FORBIDDEN, ApiErrorCode.FORBIDDEN_ROLE, message);
const inactiveReference = (message: string) =>
  new ApiException(HttpStatus.UNPROCESSABLE_ENTITY, ApiErrorCode.INACTIVE_REFERENCE, message);

/** Tipos de evento cujo `data.from`/`data.to` são ids, e de quê. */
const REF_KIND: Partial<Record<string, 'users' | 'groups' | 'companies' | 'categories'>> = {
  assigned: 'users',
  group_changed: 'groups',
  company_changed: 'companies',
  category_changed: 'categories',
};

/** T41 RN-02 a RN-04. */
const invalidForward = (message: string) =>
  new ApiException(HttpStatus.UNPROCESSABLE_ENTITY, ApiErrorCode.VALIDATION_ERROR, message);

const megabytes = (bytes: number) =>
  (bytes / (1024 * 1024)).toLocaleString('pt-BR', { maximumFractionDigits: 1 });

const attachmentNotFound = () =>
  new ApiException(HttpStatus.NOT_FOUND, ApiErrorCode.NOT_FOUND, 'Anexo não encontrado.');

const notAssignable = () =>
  new ApiException(
    HttpStatus.UNPROCESSABLE_ENTITY,
    ApiErrorCode.ASSIGNEE_NOT_IN_GROUP,
    'O responsável precisa ser um agente ativo do grupo do ticket.',
  );

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SORTS: Record<ListTicketsQuery['sort'], Prisma.TicketOrderByWithRelationInput[]> = {
  'updated_at:desc': [{ updatedAt: 'desc' }, { number: 'desc' }],
  'created_at:asc': [{ createdAt: 'asc' }, { number: 'asc' }],
  'created_at:desc': [{ createdAt: 'desc' }, { number: 'desc' }],
  // O enum do Postgres ordena pela declaração (low < medium < high < urgent).
  'priority:desc': [{ priority: 'desc' }, { updatedAt: 'desc' }],
  'number:asc': [{ number: 'asc' }],
  'number:desc': [{ number: 'desc' }],
  'resolution_due:asc': [{ resolutionDueAt: { sort: 'asc', nulls: 'last' } }, { number: 'asc' }],
};

/** T28: abertos (o relógio correndo) com a 1ª resposta ou a resolução vencida. */
const slaBreached = (now: Date): Prisma.TicketWhereInput => ({
  status: 'open',
  OR: [
    { firstResponseAt: null, firstResponseDueAt: { lt: now } },
    { resolutionDueAt: { lt: now } },
  ],
});

/** Corpo sanitizado; vazio depois de sanitizar → 422 EMPTY_BODY (RN-33). */
export function cleanBody(html: string, resolveImage?: InlineImageResolver): string {
  const clean = sanitizeHtml(html, resolveImage);
  if (!htmlHasContent(clean)) {
    throw new ApiException(
      HttpStatus.UNPROCESSABLE_ENTITY,
      ApiErrorCode.EMPTY_BODY,
      'A mensagem está vazia.',
    );
  }
  return clean;
}

const NO_UPLOAD: IncomingUpload = { files: [], inline: [] };

/**
 * T32 (RN-06 a RN-09): corpo sanitizado com as imagens do texto ligadas aos anexos. Cada chave
 * de `inlineImages` ganha um id agora; só as imagens que o corpo sanitizado referencia são
 * gravadas.
 */
export function prepareBody(
  input: { bodyHtml: string; inlineImages?: string[] | undefined },
  inline: readonly IncomingFile[],
): { bodyHtml: string; images: IncomingInlineImage[] } {
  const keys = input.inlineImages ?? [];
  if (keys.length !== inline.length) {
    throw new ApiException(
      HttpStatus.UNPROCESSABLE_ENTITY,
      ApiErrorCode.VALIDATION_ERROR,
      'inlineImages: a quantidade de chaves não confere com a de imagens enviadas',
    );
  }
  const byKey = new Map(
    keys.map((key, index) => [key, { id: randomUUID(), file: inline[index]! }]),
  );
  const bodyHtml = cleanBody(input.bodyHtml, (attribs) => {
    const key = attribs['data-inline-key'];
    return key === undefined ? undefined : byKey.get(key)?.id;
  });
  const used = new Set(referencedImageIds(bodyHtml));
  return { bodyHtml, images: [...byKey.values()].filter((image) => used.has(image.id)) };
}

@Injectable()
export class TicketsService {
  private readonly logger = new Logger(TicketsService.name);

  constructor(
    private readonly tickets: TicketsRepository,
    private readonly events: TicketEventsRepository,
    private readonly users: UsersService,
    private readonly categories: CategoriesService,
    private readonly companies: CompaniesService,
    private readonly groups: GroupsService,
    private readonly attachments: AttachmentsService,
    private readonly notifications: NotificationService,
    private readonly emitter: EventEmitter2,
    private readonly sla: SlaService,
    private readonly satisfaction: SatisfactionService,
  ) {}

  /** RN-21 a RN-30. O controller já exige agente+. */
  async update(
    actor: TicketActor,
    id: string,
    input: UpdateTicketInput,
    ip: string | null,
  ): Promise<TicketDetail> {
    await this.applyUpdate(actor, id, input, ip);
    return this.toDetail(await this.tickets.loadAfterWrite(actor, id), actor);
  }

  /**
   * T35: aplica a mesma alteração a vários tickets, cada um na própria transação e com as regras
   * do `PATCH` individual (RN-05). A falha de um não impede os outros (RN-06).
   */
  async bulkUpdate(
    actor: TicketActor,
    input: BulkUpdateTicketsInput,
    ip: string | null,
  ): Promise<BulkUpdateTicketsResponse> {
    const { changes } = input;
    // RN-04: referência inválida derruba o pedido inteiro, antes de alterar qualquer ticket.
    if (changes.groupId !== undefined && !(await this.groups.isActive(changes.groupId))) {
      throw inactiveReference('Grupo inexistente ou inativo.');
    }
    if (
      changes.categoryId !== undefined &&
      !(await this.categories.findActive(changes.categoryId))
    ) {
      throw inactiveReference('Categoria inexistente ou inativa.');
    }
    if (changes.companyId !== undefined && !(await this.companies.isActive(changes.companyId))) {
      throw inactiveReference('Unidade inexistente ou inativa.');
    }

    const results: BulkUpdateResult[] = [];
    for (const { id, version } of input.tickets) {
      const located: { number?: number } = {};
      try {
        const applied = await this.applyUpdate(actor, id, { ...changes, version }, ip, located);
        results.push({ id, ok: true, ...applied });
      } catch (error) {
        results.push(this.bulkFailure(id, located.number, error));
      }
    }

    const succeeded = results.filter((result) => result.ok).length;
    const failed = results.length - succeeded;
    // RN-12: só contagens e o nome do campo, nunca valores nem dados dos tickets.
    this.logger.log(
      `Alteração em lote por ${actor.id}: ${results.length} chamados, campo ${Object.keys(changes).join(', ')}, ${succeeded} com sucesso, ${failed} com falha`,
    );
    return { results, succeeded, failed };
  }

  /** RN-08: fora do escopo volta sem `number`; erro inesperado vira `INTERNAL_ERROR`. */
  private bulkFailure(id: string, number: number | undefined, error: unknown): BulkUpdateFailure {
    if (error instanceof ApiException) {
      const { code } = error;
      return {
        id,
        ok: false,
        ...(code === ApiErrorCode.NOT_FOUND || number === undefined ? {} : { number }),
        code,
        message: error.message,
      };
    }
    this.logger.error(
      `Alteração em lote do ticket ${id} falhou: ${error instanceof Error ? error.message : 'erro'}`,
      error instanceof Error ? error.stack : undefined,
    );
    return {
      id,
      ok: false,
      ...(number === undefined ? {} : { number }),
      code: ApiErrorCode.INTERNAL_ERROR,
      message: 'Erro inesperado ao alterar o chamado.',
    };
  }

  /**
   * Miolo do `PATCH` (RN-21 a RN-29): trava, valida, grava e enfileira na transação; emite os
   * eventos de domínio depois do commit. `located` recebe o número assim que o ticket é achado no
   * escopo, para a ação em lote identificar a falha (T35 RN-14).
   */
  private async applyUpdate(
    actor: TicketActor,
    id: string,
    input: UpdateTicketInput,
    ip: string | null,
    located: { number?: number } = {},
  ): Promise<{ number: number; changed: boolean; version: number }> {
    if (!UUID.test(id)) throw notFound();
    const { emits, outcome } = await this.tickets.transaction(async (tx) => {
      const ticket = await this.lockOrThrow(tx, actor, id);
      located.number = ticket.number;
      const unchanged = { number: ticket.number, changed: false, version: ticket.version };
      if (ticket.status === 'closed') throw ticketClosed();
      if (input.version !== ticket.version) throw versionConflict(ticket.version);

      const changes: TicketChanges = {};
      const events: Omit<NewEvent, 'ticketId' | 'actorId' | 'ip'>[] = [];
      const pending: PendingEmit[] = [];
      const changed = <K extends keyof LockedTicket>(key: K, value: LockedTicket[K] | undefined) =>
        value !== undefined && value !== ticket[key];

      const groupId = input.groupId ?? ticket.groupId;
      const companyId = input.companyId ?? ticket.companyId;

      if (input.companyId !== undefined) {
        if (!(await this.companies.isActive(input.companyId))) {
          throw inactiveReference('Unidade inexistente ou inativa.');
        }
        if (changed('companyId', input.companyId)) {
          changes.companyId = input.companyId;
          events.push(fromTo('company_changed', ticket.companyId, input.companyId));
        }
        // RN-28: a unidade também vai para o solicitante só com a flag.
        if (input.applyCompanyToRequester) {
          await this.users.setCompany(ticket.requesterId, input.companyId, tx);
        }
      }

      if (input.status !== undefined) {
        const plan = planStatusChange(ticket.status, input.status, companyId, new Date());
        if (plan) {
          changes.status = plan.to;
          Object.assign(changes, plan.timestamps);
          events.push(fromTo('status_changed', plan.from, plan.to));
          pending.push(statusEmit(id, actor.id, plan.from, plan.to));
        }
      }

      if (changed('priority', input.priority)) {
        changes.priority = input.priority;
        events.push(fromTo('priority_changed', ticket.priority, input.priority!));
      }

      if (changed('groupId', input.groupId)) {
        if (!(await this.groups.isActive(input.groupId!))) {
          throw inactiveReference('Grupo inexistente ou inativo.');
        }
        changes.groupId = input.groupId;
        events.push(fromTo('group_changed', ticket.groupId, input.groupId!));
      }

      if (changed('categoryId', input.categoryId)) {
        if (!(await this.categories.findActive(input.categoryId!))) {
          throw inactiveReference('Categoria inexistente ou inativa.');
        }
        changes.categoryId = input.categoryId;
        events.push(fromTo('category_changed', ticket.categoryId, input.categoryId!));
      }

      if (changed('assigneeId', input.assigneeId)) {
        const assigneeId = input.assigneeId ?? null;
        if (assigneeId !== null) await this.assertAssignable(actor, assigneeId, groupId);
        changes.assigneeId = assigneeId;
        events.push(fromTo('assigned', ticket.assigneeId, assigneeId));
        pending.push({
          name: TicketDomainEvent.assigned,
          payload: {
            ticketId: id,
            actorId: actor.id,
            from: ticket.assigneeId,
            to: assigneeId,
          } satisfies TicketAssignedEvent,
        });
      }

      // T36 RN-03c e RN-04: foi para outro grupo sem responsável, e o corpo não tirou o
      // responsável de propósito: o grupo de destino distribui, no mesmo incremento de versão.
      const auto =
        changes.groupId !== undefined &&
        input.assigneeId === undefined &&
        ticket.assigneeId === null
          ? await this.pickAutoAssignee(tx, groupId)
          : null;
      if (auto) changes.assigneeId = auto.assigneeId;

      if (events.length === 0) return { emits: [], outcome: unchanged };
      await this.applySla(ticket, changes);
      await this.tickets.update(tx, id, changes, true);
      for (const event of events) {
        await this.events.append(tx, { ...event, ticketId: id, actorId: actor.id, ip });
      }
      if (auto) {
        const assignedTicket = notified(ticket, {
          assigneeId: auto.assigneeId,
          groupId,
          companyId,
          categoryId: input.categoryId ?? ticket.categoryId,
        });
        pending.push(await this.recordAutoAssignment(tx, assignedTicket, auto.systemId));
      }
      if (changes.status === 'resolved') {
        await this.notifications.enqueue(tx, {
          type: 'resolved',
          ticket: notified(ticket, {
            assigneeId: input.assigneeId === undefined ? ticket.assigneeId : input.assigneeId,
            groupId,
            companyId,
            categoryId: input.categoryId ?? ticket.categoryId,
          }),
          actorId: actor.id,
        });
      }
      pending.push({
        name: TicketDomainEvent.updated,
        payload: {
          ticketId: id,
          actorId: actor.id,
          changes: events.map((e) => e.type),
        } satisfies TicketUpdatedEvent,
      });
      return {
        emits: pending,
        outcome: { number: ticket.number, changed: true, version: ticket.version + 1 },
      };
    });

    this.emitAll(emits);
    return outcome;
  }

  /** RN-31 a RN-39. */
  async addMessage(
    actor: TicketActor,
    id: string,
    input: CreateMessageInput,
    ip: string | null,
    upload: IncomingUpload = NO_UPLOAD,
  ): Promise<TicketDetail> {
    const agent = isAgent(actor);
    if (!agent && input.kind === 'internal') {
      throw forbidden('Só agentes escrevem notas internas.');
    }
    if (!agent && input.status !== undefined) {
      throw forbidden('Só agentes mudam o status do ticket.');
    }
    if (!UUID.test(id)) throw notFound();
    const { bodyHtml, images } = prepareBody(input, upload.inline);
    this.attachments.validate(upload.files);
    this.attachments.validateInline(upload.inline);
    // Antes de gravar arquivos: quem não vê o ticket recebe 404 sem tocar no storage.
    if (
      (upload.files.length > 0 || images.length > 0) &&
      !(await this.tickets.existsInScope(actor, id))
    ) {
      throw notFound();
    }
    const stored = await this.storeUpload(upload.files, images);

    const emits = await this.withStoredFiles(stored, () =>
      this.tickets.transaction(async (tx) => {
        const ticket = await this.lockOrThrow(tx, actor, id);
        if (ticket.status === 'closed') throw ticketClosed();
        if (input.version !== undefined && input.version !== ticket.version) {
          throw versionConflict(ticket.version);
        }

        const authorIsRequester = actor.id === ticket.requesterId;
        const changes: TicketChanges = {};
        const pending: PendingEmit[] = [];
        let statusEvent: Omit<NewEvent, 'ticketId' | 'actorId' | 'ip'> | null = null;

        if (input.kind === 'public' && agent && !authorIsRequester && !ticket.firstResponseAt) {
          changes.firstResponseAt = new Date();
        }

        if (input.status !== undefined) {
          const plan = planStatusChange(ticket.status, input.status, ticket.companyId, new Date());
          if (plan) {
            Object.assign(changes, { status: plan.to }, plan.timestamps);
            statusEvent = fromTo('status_changed', plan.from, plan.to);
            pending.push(statusEmit(id, actor.id, plan.from, plan.to));
          }
        } else if (
          input.kind === 'public' &&
          authorIsRequester &&
          (ticket.status === 'pending' || ticket.status === 'resolved')
        ) {
          const plan = planStatusChange(ticket.status, 'open', ticket.companyId, new Date());
          if (plan) {
            Object.assign(changes, { status: plan.to }, plan.timestamps);
            statusEvent = {
              type: 'status_changed',
              data: { from: plan.from, to: plan.to, reason: 'requester_reply' },
            };
            pending.push(statusEmit(id, actor.id, plan.from, plan.to, 'requester_reply'));
          }
        }

        const message = await this.tickets.addMessage(tx, {
          ticketId: id,
          authorId: actor.id,
          kind: input.kind,
          via: 'portal',
          bodyHtml,
        });
        await this.attachments.createRecords(tx, message.id, stored);
        await this.applySla(ticket, changes);
        // Mudar o status muda o ticket: a versão sobe, para um PATCH concorrente dar 409.
        await this.tickets.update(tx, id, changes, changes.status !== undefined);
        await this.events.append(tx, {
          ticketId: id,
          actorId: actor.id,
          type: 'message_added',
          data: { messageId: message.id, kind: input.kind },
          ip,
        });
        if (statusEvent) {
          await this.events.append(tx, { ...statusEvent, ticketId: id, actorId: actor.id, ip });
        }
        // T14: nota interna nunca gera e-mail; resolver junto com a resposta sai num e-mail só.
        const resolved = changes.status === 'resolved';
        if (input.kind === 'public') {
          await this.notifications.enqueue(tx, {
            type: 'public_reply',
            ticket: notified(ticket),
            actorId: actor.id,
            authorIsAgent: agent,
            via: 'portal',
            message: { bodyHtml, attachments: stored },
            resolved,
          });
        } else if (resolved) {
          await this.notifications.enqueue(tx, {
            type: 'resolved',
            ticket: notified(ticket),
            actorId: actor.id,
          });
        }

        pending.unshift({
          name: TicketDomainEvent.messageAdded,
          payload: {
            ticketId: id,
            messageId: message.id,
            kind: input.kind,
            authorId: actor.id,
            authorIsRequester,
          } satisfies TicketMessageAddedEvent,
        });
        return pending;
      }),
    );

    this.emitAll(emits);
    return this.toDetail(await this.tickets.loadAfterWrite(actor, id), actor);
  }

  /**
   * T41: encaminha o chamado para e-mails externos. Grava a nota interna com os destinatários, o
   * evento `forwarded` e um e-mail `forward` por destinatário. O controller já exige agente+.
   */
  async forward(
    actor: TicketActor,
    id: string,
    input: ForwardTicketData,
    ip: string | null,
    upload: IncomingUpload = NO_UPLOAD,
  ): Promise<TicketDetail> {
    if (!isAgent(actor)) throw forbidden('Só agentes encaminham chamados.');
    if (!UUID.test(id)) throw notFound();
    const { bodyHtml, images } = prepareBody(input, upload.inline);
    this.attachments.validate(upload.files);
    this.attachments.validateInline(upload.inline);
    // RN-01: quem não vê o chamado recebe 404 antes de qualquer leitura ou gravação.
    if (!(await this.tickets.existsInScope(actor, id))) throw notFound();

    const sources = await this.tickets.forwardSources(id, input.messageIds);
    if (sources.messages.length !== input.messageIds.length) {
      throw invalidForward('messageIds: há mensagens que não são deste chamado.');
    }
    await this.assertForwardRecipients(input.to, sources.requesterEmail);

    // RN-04: tudo que vai no e-mail precisa caber no teto, senão nada é gravado.
    const carried: StoredFile[] = sources.messages.flatMap((message) =>
      message.attachments.map((a) => ({
        storageKey: a.storageKey,
        filename: a.filename,
        mimeType: a.mimeType,
        sizeBytes: a.sizeBytes,
        ...(a.inline ? { inlineId: a.id } : {}),
      })),
    );
    const total =
      carried.reduce((sum, a) => sum + a.sizeBytes, 0) +
      [...upload.files, ...images.map((image) => image.file)].reduce(
        (sum, file) => sum + file.buffer.length,
        0,
      );
    const limit = this.notifications.attachmentLimitBytes;
    if (total > limit) {
      throw invalidForward(
        `Os anexos somam ${megabytes(total)} MB; o limite do e-mail é ${megabytes(limit)} MB.`,
      );
    }

    const stored = await this.storeUpload(upload.files, images);
    const emits = await this.withStoredFiles(stored, () =>
      this.tickets.transaction(async (tx) => {
        const ticket = await this.lockOrThrow(tx, actor, id);
        if (ticket.status === 'closed') throw ticketClosed();
        if (input.version !== undefined && input.version !== ticket.version) {
          throw versionConflict(ticket.version);
        }
        // RN-05: nota interna com os destinatários. RN-06: status, responsável e SLA intactos.
        const message = await this.tickets.addMessage(tx, {
          ticketId: id,
          authorId: actor.id,
          kind: 'internal',
          via: 'portal',
          bodyHtml,
          forwardTo: [...input.to],
        });
        await this.attachments.createRecords(tx, message.id, stored);
        await this.tickets.update(tx, id, {}, false);
        await this.events.append(tx, {
          ticketId: id,
          actorId: actor.id,
          type: 'message_added',
          data: { messageId: message.id, kind: 'internal' },
          ip,
        });
        await this.events.append(tx, {
          ticketId: id,
          actorId: actor.id,
          type: 'forwarded',
          data: { messageId: message.id, to: [...input.to], messageIds: [...input.messageIds] },
          ip,
        });
        await this.notifications.enqueue(tx, {
          type: 'forward',
          ticket: notified(ticket),
          actorId: actor.id,
          to: input.to,
          message: { bodyHtml, attachments: [...stored, ...carried] },
          forwardedMessages: sources.messages.map((m) => ({
            authorName: m.authorName,
            createdAt: m.createdAt,
            bodyHtml: m.bodyHtml,
            quotedHtml: m.quotedHtml,
          })),
        });
        return [
          {
            name: TicketDomainEvent.messageAdded,
            payload: {
              ticketId: id,
              messageId: message.id,
              kind: 'internal',
              authorId: actor.id,
              authorIsRequester: actor.id === ticket.requesterId,
            } satisfies TicketMessageAddedEvent,
          },
        ];
      }),
    );

    this.emitAll(emits);
    return this.toDetail(await this.tickets.loadAfterWrite(actor, id), actor);
  }

  /** T41 RN-11/RN-12: o endereço recebeu algum encaminhamento deste chamado. */
  isForwardRecipient(ticketId: string, email: string): Promise<boolean> {
    return this.tickets.isForwardRecipient(ticketId, email);
  }

  /** T41 RN-02: nem a própria caixa, nem a de um grupo, nem o solicitante, nem usuário inativo. */
  private async assertForwardRecipients(
    to: readonly string[],
    requesterEmail: string,
  ): Promise<void> {
    const own = this.notifications.mailboxAddress;
    const inbound = new Set(await this.groups.inboundEmailsAmong(to));
    for (const email of to) {
      if (email === own || inbound.has(email)) {
        throw invalidForward(`${email} é uma caixa do próprio help desk.`);
      }
      if (email === requesterEmail) {
        throw invalidForward(`${email} é o solicitante: responda pelo chamado.`);
      }
      const user = await this.users.findByEmail(email);
      if (user && !user.active) throw invalidForward(`${email} é de um usuário inativo.`);
    }
  }

  /**
   * Anexo para download (T13): o ticket precisa estar no escopo e, para quem não é agente, a
   * mensagem precisa ser pública. Qualquer falha → 404.
   */
  async openAttachment(
    viewer: ScopeUser,
    id: string,
  ): Promise<{ attachment: AttachmentRecord; stream: Readable }> {
    if (!UUID.test(id)) throw attachmentNotFound();
    const attachment = await this.attachments.findById(id);
    if (!attachment || !(await this.tickets.messageVisibleTo(viewer, attachment.messageId))) {
      throw attachmentNotFound();
    }
    try {
      return { attachment, stream: await this.attachments.open(attachment.storageKey) };
    } catch (error) {
      if (error instanceof StorageObjectNotFoundError) {
        this.logger.error(`Anexo ${attachment.id} sem objeto no storage`);
        throw attachmentNotFound();
      }
      throw error;
    }
  }

  /** Anexos comuns e imagens do texto (T32), todos ou nenhum. */
  private async storeUpload(
    files: readonly IncomingFile[],
    images: readonly IncomingInlineImage[],
  ): Promise<StoredFile[]> {
    const stored = await this.attachments.storeAll(files);
    return this.withStoredFiles(stored, async () => [
      ...stored,
      ...(await this.attachments.storeInline(images)),
    ]);
  }

  /** Se a gravação no banco falhar, os arquivos já gravados no storage são apagados. */
  private async withStoredFiles<T>(stored: StoredFile[], write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (error) {
      await this.attachments.discard(stored);
      throw error;
    }
  }

  /** Detalhe com `refs`: nomes dos ids que os eventos citam, resolvidos na leitura. */
  private async toDetail(row: TicketDetailRow, viewer: ScopeUser): Promise<TicketDetail> {
    const ids: Record<'users' | 'groups' | 'companies' | 'categories', Set<string>> = {
      users: new Set(),
      groups: new Set(),
      companies: new Set(),
      categories: new Set(),
    };
    for (const event of row.events) {
      const kind = REF_KIND[event.type];
      const data = event.data;
      if (!kind || !data || typeof data !== 'object' || Array.isArray(data)) continue;
      for (const value of [data.from, data.to]) {
        if (typeof value === 'string') ids[kind].add(value);
      }
    }
    const found = await Promise.all([
      this.users.namesByIds([...ids.users]),
      this.groups.namesByIds([...ids.groups]),
      this.companies.namesByIds([...ids.companies]),
      this.categories.namesByIds([...ids.categories]),
    ]);
    const refs = Object.fromEntries(found.flat().map((ref) => [ref.id, ref.name]));
    const detail = toTicketDetail(row, refs, isAgent(viewer));
    // T40 RN-16: a avaliação só existe na resposta para supervisor e admin.
    if (!seesAllTickets(viewer)) return detail;
    return { ...detail, satisfaction: await this.satisfaction.forTicket(row.id) };
  }

  /** T28: soma ao `changes` o efeito da mudança de status ou prioridade no SLA. */
  private async applySla(ticket: LockedTicket, changes: TicketChanges): Promise<void> {
    const next = {
      status: typeof changes.status === 'string' ? changes.status : ticket.status,
      priority: typeof changes.priority === 'string' ? changes.priority : ticket.priority,
    };
    Object.assign(changes, await this.sla.plan(ticket, next, new Date()));
  }

  private async lockOrThrow(tx: Tx, actor: ScopeUser, id: string): Promise<LockedTicket> {
    const ticket = await this.tickets.lockInScope(tx, actor, id);
    if (!ticket) throw notFound();
    return ticket;
  }

  /** RN-26: agente+ ativo e membro do grupo; supervisor e admin (ator ou atribuído) dispensam o grupo. */
  private async assertAssignable(actor: ScopeUser, assigneeId: string, groupId: string) {
    const user = await this.users.findById(assigneeId);
    if (!user || !user.active) throw notAssignable();
    const assignee = { roles: user.roles.filter(isKnownRole) };
    if (!isAgent(assignee)) throw notAssignable();
    if (seesAllTickets(actor) || seesAllTickets(assignee)) return;
    if (!(await this.groups.isMember(groupId, assigneeId))) throw notAssignable();
  }

  private emitAll(emits: PendingEmit[]): void {
    for (const { name, payload } of emits) this.emitter.emit(name, payload);
  }

  async detail(viewer: ScopeUser, id: string): Promise<TicketDetail> {
    if (!UUID.test(id)) throw notFound();
    const row = await this.tickets.findDetail(viewer, id);
    if (!row) throw notFound();
    return this.toDetail(row, viewer);
  }

  /** RN-04 a RN-11. */
  async create(
    actor: TicketActor,
    input: CreateTicketData,
    ip: string | null,
    upload: IncomingUpload = NO_UPLOAD,
  ): Promise<TicketDetail> {
    const requester = await this.resolveRequester(actor, input.requesterId);
    const source = requester.id === actor.id ? 'portal' : 'agent';

    const companyId = input.companyId ?? requester.companyId;
    if (companyId === null) {
      if (!isAgent(actor)) {
        throw new ApiException(
          HttpStatus.UNPROCESSABLE_ENTITY,
          ApiErrorCode.COMPANY_REQUIRED,
          'Informe a unidade do chamado.',
        );
      }
    } else if (!(await this.companies.isActive(companyId))) {
      throw inactiveReference('Unidade inexistente ou inativa.');
    }

    const category = await this.categories.findActive(input.categoryId);
    if (!category) throw inactiveReference('Categoria inexistente ou inativa.');
    if (!category.defaultGroup.active) {
      throw inactiveReference('O grupo responsável por esta categoria está inativo.');
    }

    if (
      input.relatedTicketId &&
      !(await this.tickets.existsInScope(requester, input.relatedTicketId))
    ) {
      throw notFound();
    }

    const { bodyHtml, images } = prepareBody(input, upload.inline);
    this.attachments.validateInline(upload.inline);
    const createdAt = new Date();
    const sla = await this.sla.initial(input.priority, createdAt);
    const stored = await this.storeUpload(upload.files, images);

    const groupId = category.defaultGroup.id;
    const { ticket: created, emits } = await this.withStoredFiles(stored, () =>
      this.tickets.transaction(async (tx) => {
        // T36 RN-03a/RN-04: só o chamado aberto pelo próprio solicitante entra no rodízio.
        const auto = source === 'portal' ? await this.pickAutoAssignee(tx, groupId) : null;
        const ticket = await this.tickets.create(tx, {
          subject: input.subject,
          priority: input.priority,
          source,
          requesterId: requester.id,
          groupId,
          assigneeId: auto?.assigneeId ?? null,
          categoryId: category.id,
          companyId,
          createdAt,
          firstResponseDueAt: sla.firstResponseDueAt,
          resolutionDueAt: sla.resolutionDueAt,
        });
        const message = await this.tickets.addMessage(tx, {
          ticketId: ticket.id,
          authorId: actor.id,
          kind: 'public',
          via: 'portal',
          bodyHtml,
        });
        await this.attachments.createRecords(tx, message.id, stored);
        await this.events.append(tx, {
          ticketId: ticket.id,
          actorId: actor.id,
          type: 'created',
          data: input.relatedTicketId ? { relatedTicketId: input.relatedTicketId } : {},
          ip,
        });
        const notifiedTicket: NotifiedTicket = {
          id: ticket.id,
          number: ticket.number,
          subject: input.subject,
          requesterId: requester.id,
          assigneeId: auto?.assigneeId ?? null,
          groupId,
          companyId,
          categoryId: category.id,
        };
        await this.notifications.enqueue(tx, {
          type: 'ticket_created',
          ticket: notifiedTicket,
          actorId: actor.id,
          message: { bodyHtml, attachments: stored },
        });
        const assigned = auto
          ? [await this.recordAutoAssignment(tx, notifiedTicket, auto.systemId)]
          : [];
        return { ticket, emits: assigned };
      }),
    );

    this.emitter.emit(TicketDomainEvent.created, {
      ticketId: created.id,
      number: created.number,
      actorId: actor.id,
      requesterId: requester.id,
      source,
    } satisfies TicketCreatedEvent);
    this.emitAll(emits);

    return this.toDetail(await this.tickets.loadAfterWrite(actor, created.id), actor);
  }

  /** T21 RN-11: o ticket que um e-mail referencia (por id via refs, ou pelo número da tag). */
  findEmailTarget(where: { id: string } | { number: number }) {
    return this.tickets.findEmailTarget(EMAIL_SCOPE, where);
  }

  /** T21 RN-13 e RN-14: ticket novo a partir de um e-mail (`source = email`). */
  async createFromEmail(
    author: EmailAuthor,
    input: {
      subject: string;
      categoryId: string;
      groupId: string;
      bodyHtml: string;
      quotedHtml: string | null;
      relatedTicketId?: string;
    },
    stored: StoredFile[],
    write: EmailWrite,
  ): Promise<{ id: string; number: number }> {
    const createdAt = new Date();
    const sla = await this.sla.initial('medium', createdAt);
    const { ticket: created, emits } = await this.tickets.transaction(async (tx) => {
      // T36 RN-03b: chamado novo por e-mail entra no rodízio do grupo.
      const auto = await this.pickAutoAssignee(tx, input.groupId);
      const ticket = await this.tickets.create(tx, {
        subject: input.subject,
        priority: 'medium',
        source: 'email',
        requesterId: author.id,
        groupId: input.groupId,
        assigneeId: auto?.assigneeId ?? null,
        categoryId: input.categoryId,
        companyId: author.companyId,
        createdAt,
        firstResponseDueAt: sla.firstResponseDueAt,
        resolutionDueAt: sla.resolutionDueAt,
      });
      const message = await this.tickets.addMessage(tx, {
        ticketId: ticket.id,
        authorId: author.id,
        kind: 'public',
        via: 'email',
        bodyHtml: input.bodyHtml,
        quotedHtml: input.quotedHtml,
      });
      await this.attachments.createRecords(tx, message.id, stored);
      await this.events.append(tx, {
        ticketId: ticket.id,
        actorId: author.id,
        type: 'created',
        data: input.relatedTicketId ? { relatedTicketId: input.relatedTicketId } : {},
      });
      await write(tx, ticket);
      const notifiedTicket: NotifiedTicket = {
        id: ticket.id,
        number: ticket.number,
        subject: input.subject,
        requesterId: author.id,
        assigneeId: auto?.assigneeId ?? null,
        groupId: input.groupId,
        companyId: author.companyId,
        categoryId: input.categoryId,
      };
      await this.notifications.enqueue(tx, {
        type: 'ticket_created',
        ticket: notifiedTicket,
        actorId: author.id,
        message: { bodyHtml: input.bodyHtml, attachments: stored },
      });
      const assigned = auto
        ? [await this.recordAutoAssignment(tx, notifiedTicket, auto.systemId)]
        : [];
      return { ticket, emits: assigned };
    });

    this.emitter.emit(TicketDomainEvent.created, {
      ticketId: created.id,
      number: created.number,
      actorId: author.id,
      requesterId: author.id,
      source: 'email',
    } satisfies TicketCreatedEvent);
    this.emitAll(emits);
    return { id: created.id, number: created.number };
  }

  /**
   * T21 RN-12: mensagem pública que chegou por e-mail num ticket existente. Ticket fechado →
   * `closed`, sem gravar nada: quem chama abre um ticket novo (RN-13).
   *
   * T41 RN-13 a RN-15: com `forward`, é a resposta a um encaminhamento — nota interna, só
   * `pending` volta para `open`, e o aviso `forward_reply` vai ao responsável ou ao grupo.
   */
  async addEmailMessage(
    author: EmailAuthor,
    ticketId: string,
    input: { bodyHtml: string; quotedHtml: string | null },
    stored: StoredFile[],
    write: EmailWrite,
    forward = false,
  ): Promise<'added' | 'closed'> {
    const agent = isAgent({ roles: toRoles(author.roles) });
    const kind = forward ? 'internal' : 'public';
    const emits = await this.tickets.transaction(async (tx) => {
      const ticket = await this.lockOrThrow(tx, EMAIL_SCOPE, ticketId);
      if (ticket.status === 'closed') return null;

      const changes: TicketChanges = {};
      const pending: PendingEmit[] = [];
      let statusEvent: Omit<NewEvent, 'ticketId' | 'actorId' | 'ip'> | null = null;
      const fromRequesterSide = !agent || author.id === ticket.requesterId;
      const reason: StatusReason = forward ? 'forward_reply' : 'requester_reply';
      // T41: o agente que responde ao aviso por e-mail grava a nota sem reabrir.
      const reopens = forward
        ? !agent && ticket.status === 'pending'
        : fromRequesterSide && (ticket.status === 'pending' || ticket.status === 'resolved');

      if (!forward && agent && author.id !== ticket.requesterId && !ticket.firstResponseAt) {
        changes.firstResponseAt = new Date();
      }
      if (reopens) {
        const plan = planStatusChange(ticket.status, 'open', ticket.companyId, new Date());
        if (plan) {
          Object.assign(changes, { status: plan.to }, plan.timestamps);
          statusEvent = {
            type: 'status_changed',
            data: { from: plan.from, to: plan.to, reason },
          };
          pending.push(statusEmit(ticketId, author.id, plan.from, plan.to, reason));
        }
      }

      const message = await this.tickets.addMessage(tx, {
        ticketId,
        authorId: author.id,
        kind,
        via: 'email',
        bodyHtml: input.bodyHtml,
        quotedHtml: input.quotedHtml,
        ...(forward ? { forwardReply: true } : {}),
      });
      await this.attachments.createRecords(tx, message.id, stored);
      await this.applySla(ticket, changes);
      await this.tickets.update(tx, ticketId, changes, changes.status !== undefined);
      await this.events.append(tx, {
        ticketId,
        actorId: author.id,
        type: 'message_added',
        data: { messageId: message.id, kind },
      });
      if (statusEvent) {
        await this.events.append(tx, { ...statusEvent, ticketId, actorId: author.id });
      }
      await write(tx, ticket);
      const notifiedMessage = { bodyHtml: input.bodyHtml, attachments: stored };
      await this.notifications.enqueue(
        tx,
        forward
          ? {
              type: 'forward_reply',
              ticket: notified(ticket),
              actorId: author.id,
              message: notifiedMessage,
            }
          : {
              type: 'public_reply',
              ticket: notified(ticket),
              actorId: author.id,
              authorIsAgent: agent,
              via: 'email',
              message: notifiedMessage,
              resolved: false,
            },
      );

      pending.unshift({
        name: TicketDomainEvent.messageAdded,
        payload: {
          ticketId,
          messageId: message.id,
          kind,
          authorId: author.id,
          authorIsRequester: author.id === ticket.requesterId,
        } satisfies TicketMessageAddedEvent,
      });
      return pending;
    });

    if (emits === null) return 'closed';
    this.emitAll(emits);
    return 'added';
  }

  /**
   * T36: o próximo agente do rodízio do grupo, com o ator do sistema que assina a atribuição.
   * `null` quando o grupo não distribui ou não tem elegível (RN-02, RN-06).
   */
  private async pickAutoAssignee(
    tx: Tx,
    groupId: string,
  ): Promise<{ assigneeId: string; systemId: string } | null> {
    const picked = await this.groups.pickAutoAssignee(tx, groupId);
    if (!picked) return null;
    const system = await this.users.findByEmail(SYSTEM_USER_EMAIL);
    if (!system) {
      this.logger.error(`Distribuição automática sem o ator do sistema (${SYSTEM_USER_EMAIL})`);
      return null;
    }
    return { assigneeId: picked.id, systemId: system.id };
  }

  /** T37: os chamados que o relatório do período usa e quantos estão em aberto agora. */
  async reportData(
    start: Date,
    end: Date,
    groupId: string | null,
    extraIds: readonly string[] = [],
  ) {
    const [tickets, openNow] = await Promise.all([
      this.tickets.findForReport(start, end, groupId, extraIds),
      this.tickets.countOpen(groupId),
    ]);
    return { tickets, openNow };
  }

  /** T40 RN-08: número e assunto do chamado para a página pública de avaliação. */
  surveyHeader(id: string): Promise<{ number: number; subject: string } | null> {
    return this.tickets.findSurveyHeader(id);
  }

  /** T40 RN-21: número, assunto, responsável e grupo dos chamados da lista de avaliações. */
  summariesByIds(ids: readonly string[]) {
    return this.tickets.findSummariesByIds(ids);
  }

  /**
   * T36 RN-12 a RN-15: evento `assigned` do sistema com `reason: 'round_robin'` e o e-mail
   * `ticket_assigned` ao agente, na transação do ticket. Devolve o evento de domínio, emitido
   * depois do commit.
   */
  private async recordAutoAssignment(
    tx: Tx,
    ticket: NotifiedTicket,
    systemId: string,
  ): Promise<PendingEmit> {
    await this.events.append(tx, {
      ticketId: ticket.id,
      actorId: systemId,
      type: 'assigned',
      data: { from: null, to: ticket.assigneeId, reason: 'round_robin' },
    });
    await this.notifications.enqueue(tx, { type: 'auto_assigned', ticket, actorId: systemId });
    return {
      name: TicketDomainEvent.assigned,
      payload: {
        ticketId: ticket.id,
        actorId: systemId,
        from: null,
        to: ticket.assigneeId,
      } satisfies TicketAssignedEvent,
    };
  }

  /**
   * T39 RN-08 e RN-09: tira o responsável desligado dos chamados abertos e pendentes, assinando
   * como o ator do sistema (`reason: 'user_deactivated'`). Nos grupos com distribuição automática,
   * o rodízio escolhe outro agente na mesma transação (o desligado já está inativo, fora dele).
   * Cada chamado tem a própria transação; um erro não impede os outros. Devolve quantos soltou.
   */
  async releaseAssignedTickets(userId: string): Promise<number> {
    const ids = await this.tickets.findOpenAssignedTo(userId);
    if (ids.length === 0) return 0;
    const system = await this.users.findByEmail(SYSTEM_USER_EMAIL);
    if (!system) throw new Error(`Ator do sistema (${SYSTEM_USER_EMAIL}) ausente: rode o seed`);

    let released = 0;
    for (const id of ids) {
      try {
        const emits = await this.tickets.transaction(async (tx) => {
          const ticket = await this.tickets.lockInScope(tx, AUTO_CLOSE_SCOPE, id);
          if (ticket?.assigneeId !== userId) return null;
          if (ticket.status !== 'open' && ticket.status !== 'pending') return null;
          const auto = await this.pickAutoAssignee(tx, ticket.groupId);
          await this.tickets.update(tx, id, { assigneeId: auto?.assigneeId ?? null }, true);
          await this.events.append(tx, {
            ticketId: id,
            actorId: system.id,
            type: 'assigned',
            data: { from: userId, to: null, reason: 'user_deactivated' },
          });
          const pending: PendingEmit[] = [
            {
              name: TicketDomainEvent.assigned,
              payload: {
                ticketId: id,
                actorId: system.id,
                from: userId,
                to: null,
              } satisfies TicketAssignedEvent,
            },
          ];
          if (auto) {
            const assigned = notified(ticket, { assigneeId: auto.assigneeId });
            pending.push(await this.recordAutoAssignment(tx, assigned, auto.systemId));
          }
          return pending;
        });
        if (emits) {
          this.emitAll(emits);
          released++;
        }
      } catch (error) {
        this.logger.error(
          `Devolução do ticket ${id} à fila falhou: ${error instanceof Error ? error.message : 'erro'}`,
        );
      }
    }
    return released;
  }

  /**
   * T27: fecha os tickets resolvidos há mais de `days` dias, assinando como o ator do sistema.
   * Cada ticket tem a própria transação e é conferido de novo com a linha travada (pode ter sido
   * reaberto entretanto). Devolve quantos fechou.
   */
  async closeExpiredResolved(days: number): Promise<number> {
    const cutoff = new Date(Date.now() - days * DAY_MS);
    const ids = await this.tickets.findResolvedBefore(cutoff, AUTO_CLOSE_BATCH);
    if (ids.length === 0) return 0;
    const system = await this.users.findByEmail(SYSTEM_USER_EMAIL);
    if (!system) throw new Error(`Ator do sistema (${SYSTEM_USER_EMAIL}) ausente: rode o seed`);

    let closed = 0;
    for (const id of ids) {
      try {
        const emits = await this.tickets.transaction(async (tx) => {
          const ticket = await this.tickets.lockInScope(tx, AUTO_CLOSE_SCOPE, id);
          if (ticket?.status !== 'resolved' || !ticket.resolvedAt || ticket.resolvedAt >= cutoff) {
            return null;
          }
          const plan = planStatusChange(ticket.status, 'closed', ticket.companyId, new Date());
          if (!plan) return null;
          await this.tickets.update(tx, id, { status: plan.to, ...plan.timestamps }, true);
          await this.events.append(tx, {
            ticketId: id,
            actorId: system.id,
            type: 'status_changed',
            data: { from: plan.from, to: plan.to, reason: 'auto_close' },
          });
          return [statusEmit(id, system.id, plan.from, plan.to, 'auto_close')];
        });
        if (emits) {
          this.emitAll(emits);
          closed++;
        }
      } catch (error) {
        // Um ticket com problema não impede os outros; ele volta no próximo ciclo.
        this.logger.error(
          `Fechamento automático do ticket ${id} falhou: ${error instanceof Error ? error.message : 'erro'}`,
        );
      }
    }
    return closed;
  }

  /**
   * T28: recalcula os prazos depois de uma mudança de metas, horário ou feriados (tickets não
   * fechados) ou, com `missingOnly`, preenche os tickets que nunca tiveram prazo (backfill na
   * subida). Devolve quantos gravou.
   */
  async recomputeSla(missingOnly = false): Promise<number> {
    const context = await this.sla.context();
    if (context.policies.size === 0) return 0;
    let updated = 0;
    for (const row of await this.tickets.findForSla(missingOnly)) {
      const fields: Partial<SlaFields> = this.sla.dueDates(context, row);
      // Backfill de ticket anterior à T28: a pausa atual começa na última data conhecida.
      if (missingOnly && row.slaPausedAt === null && row.status !== 'open') {
        fields.slaPausedAt = row.resolvedAt ?? row.closedAt ?? row.updatedAt;
      }
      updated += await this.tickets.setSla(row, fields);
    }
    return updated;
  }

  /** RN-12 a RN-17. */
  async list(viewer: ScopeUser, query: ListTicketsQuery): Promise<TicketListResponse> {
    const view = query.view ?? this.defaultView(viewer);
    if (!isAgent(viewer) && view !== 'requested') {
      throw forbidden('Esta visão é só para agentes.');
    }

    const statuses = query.status ?? (view === 'requested' ? undefined : AGENT_DEFAULT_STATUSES);
    const filters: Prisma.TicketWhereInput[] = [this.viewFilter(viewer, view)];
    if (statuses) filters.push({ status: { in: statuses } });
    if (query.priority) filters.push({ priority: { in: query.priority } });
    if (query.noCompany) filters.push({ companyId: null });
    else if (query.companyId) filters.push({ companyId: query.companyId });
    if (query.groupId) filters.push({ groupId: query.groupId });
    if (query.slaBreached) filters.push(slaBreached(new Date()));
    const search = searchFilter(query.q);
    // T38 RN-03: casa pelos campos (#48) ou pelo texto das mensagens e nomes de anexos.
    const term = textSearchTerm(query.q);
    const words = term ? attachmentWords(term) : [];
    const textIds = term ? await this.tickets.findTextMatches(viewer, term, words) : [];
    if (search) {
      filters.push(textIds.length > 0 ? { OR: [search, { id: { in: textIds } }] } : search);
    }

    const { rows, total } = await this.tickets.list(viewer, { AND: filters }, SORTS[query.sort], {
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    });
    const agentView = isAgent(viewer);
    const textMatched = new Set(textIds);
    const matches = term
      ? await this.tickets.findTextSnippets(
          viewer,
          rows.filter((row) => textMatched.has(row.id)).map((row) => row.id),
          term,
          words,
        )
      : new Map<string, TicketMatch>();
    return {
      items: rows.map((row) => {
        const match = matches.get(row.id);
        return { ...toTicketSummary(row, agentView), ...(match ? { match } : {}) };
      }),
      total,
      page: query.page,
      pageSize: query.pageSize,
    };
  }

  /** RN-18: contadores das filas do agente (abertos e pendentes, dentro do escopo). */
  async counters(viewer: ScopeUser): Promise<TicketCounters> {
    const open: Prisma.TicketWhereInput = { status: { in: OPEN_STATUSES } };
    const [mine, group, unassigned, noCompany, breached] = await Promise.all([
      this.tickets.count(viewer, { AND: [open, this.viewFilter(viewer, 'mine')] }),
      this.tickets.count(viewer, { AND: [open, this.viewFilter(viewer, 'group')] }),
      this.tickets.count(viewer, { AND: [open, this.viewFilter(viewer, 'unassigned')] }),
      this.tickets.count(viewer, { AND: [open, { companyId: null }] }),
      this.tickets.count(viewer, slaBreached(new Date())),
    ]);
    return { mine, group, unassigned, noCompany, slaBreached: breached };
  }

  private defaultView(viewer: ScopeUser): TicketView {
    if (seesAllTickets(viewer)) return 'all';
    return isAgent(viewer) ? 'group' : 'requested';
  }

  /** RN-13. Aplicado por cima do `ticketScope`, que o repositório sempre inclui. */
  private viewFilter(viewer: ScopeUser, view: TicketView): Prisma.TicketWhereInput {
    const myGroups = { groupId: { in: [...viewer.groupIds] } };
    const filters: Record<TicketView, Prisma.TicketWhereInput> = {
      requested: { requesterId: viewer.id },
      mine: { assigneeId: viewer.id },
      group: myGroups,
      unassigned: seesAllTickets(viewer) ? { assigneeId: null } : { assigneeId: null, ...myGroups },
      all: {},
    };
    return filters[view];
  }

  /** RN-05: `requesterId` só para agente+, e precisa existir (pode ser terceiro). */
  private async resolveRequester(
    actor: TicketActor,
    requesterId: string | undefined,
  ): Promise<TicketActor> {
    if (requesterId === undefined || requesterId === actor.id) return actor;
    if (!isAgent(actor)) throw forbidden('Só agentes abrem chamados em nome de outra pessoa.');
    const user = await this.users.findById(requesterId);
    if (!user) throw inactiveReference('Solicitante inexistente.');
    return {
      id: user.id,
      roles: toRoles(user.roles),
      groupIds: user.groupMemberships.map((m) => m.groupId),
      companyId: user.companyId,
    };
  }
}

/** O ticket para as notificações, com o que mudou nesta transação por cima. */
function notified(
  ticket: LockedTicket,
  overrides: Partial<
    Pick<NotifiedTicket, 'assigneeId' | 'groupId' | 'companyId' | 'categoryId'>
  > = {},
): NotifiedTicket {
  return {
    id: ticket.id,
    number: ticket.number,
    subject: ticket.subject,
    requesterId: ticket.requesterId,
    assigneeId: ticket.assigneeId,
    groupId: ticket.groupId,
    companyId: ticket.companyId,
    categoryId: ticket.categoryId,
    ...overrides,
  };
}

function isKnownRole(role: string): role is 'admin' | 'supervisor' | 'agente' {
  return role === 'admin' || role === 'supervisor' || role === 'agente';
}

function fromTo(
  type: string,
  from: string | null,
  to: string | null,
): Omit<NewEvent, 'ticketId' | 'actorId' | 'ip'> {
  return { type, data: { from, to } };
}

function statusEmit(
  ticketId: string,
  actorId: string,
  from: TicketStatus,
  to: TicketStatus,
  reason?: StatusReason,
): PendingEmit {
  return {
    name: TicketDomainEvent.statusChanged,
    payload: {
      ticketId,
      actorId,
      from,
      to,
      ...(reason ? { reason } : {}),
    } satisfies TicketStatusChangedEvent,
  };
}
