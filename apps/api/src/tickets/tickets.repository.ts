import { Injectable } from '@nestjs/common';
import type { TicketStatus } from '@helpdesk/shared';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { isAgent, ticketScope, type ScopeUser } from './ticket-scope.js';
import { escapeLike, MATCH_END, MATCH_START, restoreAccents } from './ticket-search.js';

export type Tx = Prisma.TransactionClient;

const person = { select: { id: true, name: true } } as const;
const ref = { select: { id: true, name: true } } as const;

/** Mensagens e eventos que um usuário pode ver (RN-19): a omissão é feita na query. */
function visibility(viewer: Pick<ScopeUser, 'roles'>) {
  const agent = isAgent(viewer);
  return {
    messages: agent ? {} : { kind: 'public' as const },
    events: agent
      ? {}
      : {
          NOT: [
            { type: 'message_added', data: { path: ['kind'], equals: 'internal' } },
            // T41 RN-18: o encaminhamento e o que a resposta dele causou não aparecem.
            { type: 'forwarded' },
            { type: 'status_changed', data: { path: ['reason'], equals: 'forward_reply' } },
          ],
        },
  };
}

function detailInclude(viewer: Pick<ScopeUser, 'roles'>) {
  const visible = visibility(viewer);
  return {
    requester: {
      select: {
        id: true,
        name: true,
        email: true,
        isExternal: true,
        company: ref,
        department: ref,
      },
    },
    assignee: person,
    group: ref,
    category: ref,
    company: ref,
    messages: {
      where: visible.messages,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      include: {
        author: { select: { id: true, name: true, roles: true } },
        attachments: {
          select: { id: true, filename: true, mimeType: true, sizeBytes: true, inline: true },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        },
      },
    },
    events: {
      where: visible.events,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      include: { actor: person },
    },
  } satisfies Prisma.TicketInclude;
}

function summaryInclude(viewer: Pick<ScopeUser, 'roles'>) {
  return {
    requester: { select: { id: true, name: true, isExternal: true } },
    assignee: person,
    group: ref,
    category: ref,
    company: ref,
    messages: {
      where: visibility(viewer).messages,
      orderBy: { createdAt: 'desc' },
      take: 1,
      select: { createdAt: true },
    },
  } satisfies Prisma.TicketInclude;
}

export type TicketDetailRow = Prisma.TicketGetPayload<{
  include: ReturnType<typeof detailInclude>;
}>;
export type TicketSummaryRow = Prisma.TicketGetPayload<{
  include: ReturnType<typeof summaryInclude>;
}>;

const lockedState = {
  id: true,
  number: true,
  subject: true,
  status: true,
  priority: true,
  version: true,
  requesterId: true,
  assigneeId: true,
  groupId: true,
  categoryId: true,
  companyId: true,
  firstResponseAt: true,
  resolvedAt: true,
  createdAt: true,
  slaPausedAt: true,
  slaPausedMinutes: true,
} satisfies Prisma.TicketSelect;

export type LockedTicket = Prisma.TicketGetPayload<{ select: typeof lockedState }>;

export type TicketChanges = Pick<
  Prisma.TicketUncheckedUpdateInput,
  | 'status'
  | 'priority'
  | 'assigneeId'
  | 'groupId'
  | 'categoryId'
  | 'companyId'
  | 'firstResponseAt'
  | 'resolvedAt'
  | 'closedAt'
  | 'firstResponseDueAt'
  | 'resolutionDueAt'
  | 'slaPausedAt'
  | 'slaPausedMinutes'
>;

export interface NewTicket {
  subject: string;
  priority: Prisma.TicketCreateInput['priority'];
  source: Prisma.TicketCreateInput['source'];
  requesterId: string;
  groupId: string;
  /** T36: já nasce atribuído quando a distribuição automática escolheu alguém. */
  assigneeId?: string | null;
  categoryId: string;
  companyId: string | null;
  createdAt: Date;
  firstResponseDueAt: Date | null;
  resolutionDueAt: Date | null;
}

/** T28: o que o recálculo do SLA lê de cada ticket. */
const slaRowSelect = {
  id: true,
  createdAt: true,
  updatedAt: true,
  priority: true,
  status: true,
  slaPausedAt: true,
  slaPausedMinutes: true,
  resolvedAt: true,
  closedAt: true,
} satisfies Prisma.TicketSelect;

export type SlaRow = Prisma.TicketGetPayload<{ select: typeof slaRowSelect }>;

export interface NewMessage {
  ticketId: string;
  authorId: string;
  kind: 'public' | 'internal';
  via: 'portal' | 'email';
  bodyHtml: string;
  quotedHtml?: string | null;
  /** T41 RN-05: destinatários, na nota interna que encaminhou. */
  forwardTo?: string[];
  /** T41 RN-13: nota criada pela resposta a um encaminhamento. */
  forwardReply?: boolean;
}

/** T41: o que o encaminhamento precisa ler do chamado antes de gravar. */
export interface ForwardSources {
  requesterEmail: string;
  messages: {
    id: string;
    bodyHtml: string;
    quotedHtml: string | null;
    createdAt: Date;
    authorName: string;
    attachments: {
      id: string;
      storageKey: string;
      filename: string;
      mimeType: string;
      sizeBytes: number;
      inline: boolean;
    }[];
  }[];
}

/**
 * Acesso a `tickets` e `ticket_messages`. Toda leitura aplica `ticketScope` (RN-01); a única
 * exceção é `loadAfterWrite`, usada para devolver o resultado de uma escrita já autorizada.
 */
@Injectable()
export class TicketsRepository {
  constructor(private readonly prisma: PrismaService) {}

  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(fn);
  }

  /** Detalhe dentro do escopo; `null` se não existe ou está fora (o chamador responde 404). */
  findDetail(viewer: ScopeUser, id: string): Promise<TicketDetailRow | null> {
    return this.prisma.ticket.findFirst({
      where: { AND: [ticketScope(viewer), { id }] },
      include: detailInclude(viewer),
    });
  }

  /** Só para o retorno de uma escrita autorizada (ex.: agente que move o ticket para outro grupo). */
  loadAfterWrite(viewer: Pick<ScopeUser, 'roles'>, id: string): Promise<TicketDetailRow> {
    return this.prisma.ticket.findUniqueOrThrow({ where: { id }, include: detailInclude(viewer) });
  }

  async existsInScope(viewer: ScopeUser, id: string): Promise<boolean> {
    const found = await this.prisma.ticket.findFirst({
      where: { AND: [ticketScope(viewer), { id }] },
      select: { id: true },
    });
    return found !== null;
  }

  /** Mensagem num ticket do escopo e visível ao usuário (interna só para agente+). */
  async messageVisibleTo(viewer: ScopeUser, messageId: string): Promise<boolean> {
    const found = await this.prisma.ticketMessage.findFirst({
      where: { id: messageId, ticket: ticketScope(viewer), ...visibility(viewer).messages },
      select: { id: true },
    });
    return found !== null;
  }

  async list(
    viewer: ScopeUser,
    filter: Prisma.TicketWhereInput,
    orderBy: Prisma.TicketOrderByWithRelationInput[],
    page: { skip: number; take: number },
  ): Promise<{ rows: TicketSummaryRow[]; total: number }> {
    const where = { AND: [ticketScope(viewer), filter] };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.ticket.findMany({
        where,
        orderBy,
        skip: page.skip,
        take: page.take,
        include: summaryInclude(viewer),
      }),
      this.prisma.ticket.count({ where }),
    ]);
    return { rows, total };
  }

  /**
   * T38 RN-01 a RN-05: ids dos chamados com uma mensagem que casa com o termo (full-text, sem
   * acento, dicionário portuguese) ou com anexos cujos nomes têm todas as palavras. Só mensagens
   * e anexos públicos para quem não é agente (RN-02); o escopo do chamado é aplicado por quem
   * chama, na mesma listagem.
   */
  async findTextMatches(viewer: ScopeUser, term: string, words: string[]): Promise<string[]> {
    const visible = isAgent(viewer) ? Prisma.sql`TRUE` : Prisma.sql`m.kind = 'public'`;
    const query = Prisma.sql`websearch_to_tsquery('portuguese', helpdesk_fold(${term}))`;
    const attachments =
      words.length === 0
        ? Prisma.empty
        : Prisma.sql`
          UNION
          SELECT m.ticket_id FROM attachments a
          JOIN ticket_messages m ON m.id = a.message_id
          WHERE ${visible} AND NOT a.inline
          GROUP BY m.ticket_id
          HAVING ${Prisma.join(
            words.map(
              (word) =>
                Prisma.sql`bool_or(lower(helpdesk_fold(a.filename)) LIKE '%' || lower(helpdesk_fold(${escapeLike(word)})) || '%' ESCAPE '\\')`,
            ),
            ' AND ',
          )}`;
    const rows = await this.prisma.$queryRaw<{ ticket_id: string }[]>`
      SELECT DISTINCT m.ticket_id FROM ticket_messages m
      WHERE m.search_vector @@ ${query} AND ${visible}
      ${attachments}`;
    return rows.map((row) => row.ticket_id);
  }

  /**
   * T38 RN-08: para cada chamado, o trecho da mensagem mais recente que casa (texto puro, com
   * marcadores) ou, sem mensagem, o primeiro anexo cujo nome casa.
   */
  async findTextSnippets(
    viewer: ScopeUser,
    ticketIds: string[],
    term: string,
    words: string[],
  ): Promise<Map<string, { snippet: string; source: 'public' | 'internal' | 'attachment' }>> {
    const found = new Map<
      string,
      { snippet: string; source: 'public' | 'internal' | 'attachment' }
    >();
    if (ticketIds.length === 0) return found;
    const visible = isAgent(viewer) ? Prisma.sql`TRUE` : Prisma.sql`m.kind = 'public'`;
    const ids = Prisma.sql`ARRAY[${Prisma.join(ticketIds)}]::uuid[]`;
    const messages = await this.prisma.$queryRaw<
      { ticket_id: string; kind: 'public' | 'internal'; headline: string; plain: string }[]
    >`
      SELECT DISTINCT ON (m.ticket_id) m.ticket_id, m.kind::text AS kind,
        ts_headline('portuguese', helpdesk_fold(t.plain), q,
          ${`StartSel=${MATCH_START}, StopSel=${MATCH_END}, MaxWords=30, MinWords=12, ShortWord=2`}) AS headline,
        t.plain
      FROM ticket_messages m
      CROSS JOIN LATERAL (SELECT websearch_to_tsquery('portuguese', helpdesk_fold(${term})) AS q) w
      CROSS JOIN LATERAL (
        SELECT trim(regexp_replace(
          coalesce(helpdesk_plain_text(m.body_html), '') || ' ' ||
          coalesce(helpdesk_plain_text(m.quoted_html), ''), '\\s+', ' ', 'g')) AS plain
      ) t
      WHERE m.ticket_id = ANY(${ids}) AND m.search_vector @@ w.q AND ${visible}
      ORDER BY m.ticket_id, m.created_at DESC`;
    for (const row of messages) {
      found.set(row.ticket_id, {
        snippet: restoreAccents(row.headline, row.plain),
        source: row.kind,
      });
    }

    const missing = ticketIds.filter((id) => !found.has(id));
    if (missing.length === 0 || words.length === 0) return found;
    const files = await this.prisma.$queryRaw<{ ticket_id: string; filename: string }[]>`
      SELECT DISTINCT ON (m.ticket_id) m.ticket_id, a.filename
      FROM attachments a JOIN ticket_messages m ON m.id = a.message_id
      WHERE m.ticket_id = ANY(ARRAY[${Prisma.join(missing)}]::uuid[]) AND ${visible} AND NOT a.inline
        AND ${Prisma.join(
          words.map(
            (word) =>
              Prisma.sql`lower(helpdesk_fold(a.filename)) LIKE '%' || lower(helpdesk_fold(${escapeLike(word)})) || '%' ESCAPE '\\'`,
          ),
          ' OR ',
        )}
      ORDER BY m.ticket_id, m.created_at DESC`;
    for (const row of files) {
      found.set(row.ticket_id, { snippet: `Anexo: ${row.filename}`, source: 'attachment' });
    }
    return found;
  }

  count(viewer: ScopeUser, filter: Prisma.TicketWhereInput): Promise<number> {
    return this.prisma.ticket.count({ where: { AND: [ticketScope(viewer), filter] } });
  }

  /**
   * Trava a linha do ticket (`SELECT ... FOR UPDATE`) e devolve o estado atual, dentro do escopo.
   * `null` se não existe ou está fora do escopo. Serializa escritas concorrentes no mesmo ticket.
   */
  async lockInScope(tx: Tx, viewer: ScopeUser, id: string): Promise<LockedTicket | null> {
    await tx.$queryRaw`SELECT id FROM tickets WHERE id = ${id}::uuid FOR UPDATE`;
    return tx.ticket.findFirst({
      where: { AND: [ticketScope(viewer), { id }] },
      select: lockedState,
    });
  }

  /** T28: tickets para recalcular o SLA: os não fechados ou, no backfill, os que nunca tiveram prazo. */
  findForSla(missingOnly: boolean): Promise<SlaRow[]> {
    return this.prisma.ticket.findMany({
      where: missingOnly
        ? { firstResponseDueAt: null, resolutionDueAt: null }
        : { status: { not: 'closed' } },
      select: slaRowSelect,
    });
  }

  /**
   * T28: grava só as colunas de SLA, sem mexer em `updated_at` nem na versão. Se o status ou a pausa
   * mudaram desde a leitura, não grava (a escrita concorrente já calculou o SLA). Devolve 1 ou 0.
   */
  async setSla(
    row: SlaRow,
    fields: Pick<TicketChanges, 'firstResponseDueAt' | 'resolutionDueAt' | 'slaPausedAt'>,
  ): Promise<number> {
    const { count } = await this.prisma.ticket.updateMany({
      where: { id: row.id, status: row.status, slaPausedMinutes: row.slaPausedMinutes },
      data: { ...fields, updatedAt: row.updatedAt },
    });
    return count;
  }

  /** T39 RN-08: ids dos chamados abertos ou pendentes com este responsável. */
  async findOpenAssignedTo(userId: string): Promise<string[]> {
    const rows = await this.prisma.ticket.findMany({
      where: { assigneeId: userId, status: { in: ['open', 'pending'] } },
      orderBy: { number: 'asc' },
      select: { id: true },
    });
    return rows.map((row) => row.id);
  }

  /** T27: ids dos tickets resolvidos antes de `cutoff`, os mais antigos primeiro. */
  async findResolvedBefore(cutoff: Date, limit: number): Promise<string[]> {
    const rows = await this.prisma.ticket.findMany({
      where: { status: 'resolved', resolvedAt: { lt: cutoff } },
      orderBy: { resolvedAt: 'asc' },
      take: limit,
      select: { id: true },
    });
    return rows.map((row) => row.id);
  }

  /**
   * T37: chamados com algum marco (criação, 1ª resposta, resolução, fechamento ou prazo do SLA)
   * em `[start, end)`, só com as colunas que o relatório usa (RN-17). T40 RN-19: `extraIds` são
   * chamados avaliados no período sem outro marco nele.
   */
  findForReport(start: Date, end: Date, groupId: string | null, extraIds: readonly string[] = []) {
    const range = { gte: start, lt: end };
    return this.prisma.ticket.findMany({
      where: {
        ...(groupId ? { groupId } : {}),
        OR: [
          ...(extraIds.length > 0 ? [{ id: { in: [...extraIds] } }] : []),
          { createdAt: range },
          { firstResponseAt: range },
          { resolvedAt: range },
          { closedAt: range },
          { firstResponseDueAt: range },
          { resolutionDueAt: range },
        ],
      },
      select: {
        id: true,
        groupId: true,
        assigneeId: true,
        companyId: true,
        categoryId: true,
        source: true,
        priority: true,
        status: true,
        createdAt: true,
        firstResponseAt: true,
        resolvedAt: true,
        closedAt: true,
        firstResponseDueAt: true,
        resolutionDueAt: true,
        slaPausedMinutes: true,
      },
    });
  }

  /** T40 RN-08: número e assunto para a página pública de avaliação (sem escopo: o token autoriza). */
  findSurveyHeader(id: string) {
    return this.prisma.ticket.findUnique({
      where: { id },
      select: { number: true, subject: true },
    });
  }

  /** T40 RN-21: o que a lista de avaliações do relatório mostra de cada chamado. */
  findSummariesByIds(ids: readonly string[]) {
    if (ids.length === 0) return Promise.resolve([]);
    return this.prisma.ticket.findMany({
      where: { id: { in: [...ids] } },
      select: { id: true, number: true, subject: true, assigneeId: true, groupId: true },
    });
  }

  /** T37 RN-04: abertos e pendentes agora. */
  countOpen(groupId: string | null): Promise<number> {
    return this.prisma.ticket.count({
      where: { status: { in: ['open', 'pending'] }, ...(groupId ? { groupId } : {}) },
    });
  }

  /** Grava as mudanças; `bumpVersion` incrementa `version` (RN-22). Sempre atualiza `updated_at`. */
  async update(tx: Tx, id: string, changes: TicketChanges, bumpVersion: boolean): Promise<void> {
    await tx.ticket.update({
      where: { id },
      data: {
        ...changes,
        ...(bumpVersion ? { version: { increment: 1 } } : {}),
        updatedAt: new Date(),
      },
    });
  }

  async create(
    tx: Tx,
    data: NewTicket,
  ): Promise<{ id: string; number: number; status: TicketStatus }> {
    return tx.ticket.create({ data, select: { id: true, number: true, status: true } });
  }

  /** Ticket que um e-mail referencia (T21), por id ou número, dentro do escopo do leitor. */
  findEmailTarget(
    viewer: ScopeUser,
    where: { id: string } | { number: number },
  ): Promise<{ id: string; number: number; requesterId: string; status: TicketStatus } | null> {
    return this.prisma.ticket.findFirst({
      where: { AND: [ticketScope(viewer), where] },
      select: { id: true, number: true, requesterId: true, status: true },
    });
  }

  /**
   * T41 RN-02/RN-03: e-mail do solicitante e as mensagens escolhidas, só as deste chamado, em
   * ordem cronológica. Quem chama já conferiu o escopo.
   */
  async forwardSources(ticketId: string, messageIds: readonly string[]): Promise<ForwardSources> {
    const [ticket, messages] = await Promise.all([
      this.prisma.ticket.findUniqueOrThrow({
        where: { id: ticketId },
        select: { requester: { select: { email: true } } },
      }),
      messageIds.length === 0
        ? Promise.resolve([])
        : this.prisma.ticketMessage.findMany({
            where: { ticketId, id: { in: [...messageIds] } },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            select: {
              id: true,
              bodyHtml: true,
              quotedHtml: true,
              createdAt: true,
              author: { select: { name: true } },
              attachments: {
                select: {
                  id: true,
                  storageKey: true,
                  filename: true,
                  mimeType: true,
                  sizeBytes: true,
                  inline: true,
                },
                orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
              },
            },
          }),
    ]);
    return {
      requesterEmail: ticket.requester.email.toLowerCase(),
      messages: messages.map(({ author, ...message }) => ({ ...message, authorName: author.name })),
    };
  }

  /** T41 RN-11/RN-12: o endereço recebeu algum encaminhamento deste chamado. */
  async isForwardRecipient(ticketId: string, email: string): Promise<boolean> {
    const found = await this.prisma.ticketMessage.findFirst({
      where: { ticketId, forwardTo: { has: email.toLowerCase() } },
      select: { id: true },
    });
    return found !== null;
  }

  async addMessage(tx: Tx, data: NewMessage): Promise<{ id: string }> {
    return tx.ticketMessage.create({ data, select: { id: true } });
  }
}

export interface NewEvent {
  ticketId: string;
  actorId: string;
  type: string;
  data?: Prisma.InputJsonObject;
  ip?: string | null;
}

/** `ticket_events` é append-only: este repositório só insere (CT-50). */
@Injectable()
export class TicketEventsRepository {
  async append(tx: Tx, event: NewEvent): Promise<void> {
    await tx.ticketEvent.create({
      data: {
        ticketId: event.ticketId,
        actorId: event.actorId,
        type: event.type,
        data: event.data ?? {},
        ip: event.ip ?? null,
      },
    });
  }
}
