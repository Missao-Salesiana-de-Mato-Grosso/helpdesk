// Spec docs/specs/T41-encaminhar-externo.md — encaminhar chamado para e-mail externo e receber a resposta.
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import type { TicketDetail } from '@helpdesk/shared';
import request, { type Response } from 'supertest';
import { InboundEmailService } from '../src/inbound-email/inbound-email.service.js';
import { MAILER, type Mailer, type OutgoingMail } from '../src/notifications/mailer.js';
import { NotificationService } from '../src/notifications/notification.service.js';
import { E2E_INBOX_PATH } from '../vitest.config.e2e.js';
import { createTestApp, type TestApp } from './setup/auth.js';
import { truncateAll } from './setup/db.js';
import {
  createTicketsFixture,
  type FixtureUser,
  type TicketsFixture,
} from './setup/tickets-fixture.js';

type Login = Exclude<FixtureUser, 'ext1'>;

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- corpo do Supertest é `any`.
const detailOf = (res: Response) => res.body as TicketDetail;
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- payload gravado pelo enqueue.
const payloadOf = (row: { payload: unknown }) => row.payload as Record<string, unknown>;

const INBOX = E2E_INBOX_PATH;
const OWN = 'suporte@missaosalesiana.org.br';
const SUPPLIER = 'fornecedor@externo.com.br';
const OTHER = 'outro@externo.com.br';
const email = (user: FixtureUser) => `${user}@missaosalesiana.org.br`;

/** Grava o que seria enviado, sem SMTP. */
class RecordingMailer implements Mailer {
  sent: OutgoingMail[] = [];
  send(mail: OutgoingMail): Promise<void> {
    for (const attachment of mail.attachments) attachment.content.destroy();
    this.sent.push(mail);
    return Promise.resolve();
  }
}

const forwardBody = (extra: object = {}) => ({
  to: [SUPPLIER],
  bodyHtml: '<p>Podem orçar?</p>',
  ...extra,
});

let counter = 0;
/** E-mail mínimo em texto puro. */
function eml(options: { from: string; subject?: string; inReplyTo?: string; body?: string }) {
  counter += 1;
  return [
    `From: ${options.from}`,
    `To: ${OWN}`,
    `Subject: ${options.subject ?? 'Re: assunto'}`,
    'Date: Sat, 24 Oct 2026 12:00:00 -0400',
    `Message-ID: <t41-${counter}-${Date.now()}@externo.com.br>`,
    ...(options.inReplyTo ? [`In-Reply-To: ${options.inReplyTo}`] : []),
    'Content-Type: text/plain; charset="UTF-8"',
    '',
    options.body ?? 'Orçamento em anexo.',
    '',
  ].join('\n');
}

describe('encaminhar para e-mail externo — T41 (e2e)', () => {
  let t: TestApp;
  let f: TicketsFixture;
  let inbound: InboundEmailService;
  let notifications: NotificationService;
  const mailer = new RecordingMailer();

  beforeAll(async () => {
    t = await createTestApp({ providers: [{ provide: MAILER, useValue: mailer }] });
    inbound = t.app.get(InboundEmailService);
    notifications = t.app.get(NotificationService);
  });

  afterAll(async () => {
    await t.app.close();
    await rm(INBOX, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await truncateAll(t.prisma);
    t.cache.clear();
    vi.restoreAllMocks();
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    mailer.sent = [];
    await rm(INBOX, { recursive: true, force: true });
    await mkdir(INBOX, { recursive: true });
    f = await createTicketsFixture(t);
    await t.prisma.category.create({ data: { name: 'Geral', defaultGroupId: f.G1 } });
  });

  const http = () => request(t.app.getHttpServer());
  const as = async (user: Login) => `Bearer ${await f.token(user)}`;
  const forward = async (user: Login, ticketId: string, body: object) =>
    http()
      .post(`/api/tickets/${ticketId}/forward`)
      .set('Authorization', await as(user))
      .send(body);

  let fileCounter = 0;
  const drop = async (content: string) => {
    fileCounter += 1;
    await writeFile(join(INBOX, `${String(fileCounter).padStart(4, '0')}.eml`), content);
  };
  const poll = () => inbound.pollMailbox();
  /** Só o que ainda não saiu: os e-mails já entregues ficam para o thread (RN-09). */
  const outbox = async () =>
    (
      await t.prisma.notification.findMany({
        where: { status: 'pending' },
        orderBy: [{ createdAt: 'asc' }, { toEmail: 'asc' }],
      })
    ).map((n) => [n.template, n.toEmail]);
  const messagesOf = (ticketId: string) =>
    t.prisma.ticketMessage.findMany({ where: { ticketId }, orderBy: { createdAt: 'asc' } });
  const firstMessage = async (ticketId: string) =>
    (await t.prisma.ticketMessage.findFirstOrThrow({ where: { ticketId } })).id;

  /** Encaminha para SUPPLIER, entrega a outbox e devolve o Message-ID do `forward`. */
  async function forwarded(
    status: 'open' | 'pending' | 'resolved' = 'open',
    assignee: 'ag1' | null = 'ag1',
    to = SUPPLIER,
  ) {
    const ticket = await f.ticket({ requester: 'req1', group: 'G1', status, assignee });
    const res = await forward('ag1', ticket.id, forwardBody({ to: [to] }));
    expect(res.status).toBe(201);
    await notifications.processOutbox();
    const sent = mailer.sent.find((mail) => mail.to === to);
    expect(sent).toBeDefined();
    mailer.sent = [];
    return { ticket, messageId: sent!.messageId };
  }

  describe('encaminhar', () => {
    it('CT-01 nota interna com destinatários, evento, um forward por endereço; nada muda no chamado', async () => {
      const ticket = await f.ticket({ requester: 'req1', group: 'G1', assignee: 'ag1' });
      const before = await t.prisma.ticket.findUniqueOrThrow({ where: { id: ticket.id } });
      const res = await forward(
        'ag1',
        ticket.id,
        forwardBody({ to: [SUPPLIER, OTHER], messageIds: [await firstMessage(ticket.id)] }),
      );
      expect(res.status).toBe(201);

      const note = detailOf(res).messages.at(-1);
      expect(note).toMatchObject({
        kind: 'internal',
        via: 'portal',
        forwardTo: [SUPPLIER, OTHER],
        forwardReply: false,
      });
      const events = await t.prisma.ticketEvent.findMany({
        where: { ticketId: ticket.id, type: 'forwarded' },
      });
      expect(events).toHaveLength(1);
      expect(events[0]!.data).toMatchObject({ messageId: note!.id, to: [SUPPLIER, OTHER] });
      expect(await outbox()).toEqual([
        ['forward', SUPPLIER],
        ['forward', OTHER],
      ]);
      const after = await t.prisma.ticket.findUniqueOrThrow({ where: { id: ticket.id } });
      expect(after).toMatchObject({
        status: before.status,
        assigneeId: before.assigneeId,
        firstResponseAt: null,
        version: before.version,
      });
    });

    it('CT-02 de 1 a 5 destinatários, sem repetição', async () => {
      const ticket = await f.ticket({ requester: 'req1', group: 'G1' });
      const six = Array.from({ length: 6 }, (_, i) => `p${i}@externo.com.br`);
      for (const to of [[], six, [SUPPLIER, SUPPLIER.toUpperCase()]]) {
        const res = await forward('ag1', ticket.id, forwardBody({ to }));
        expect(res.status).toBe(422);
        expect(res.body).toMatchObject({ code: 'VALIDATION_ERROR' });
      }
    });

    it('CT-03 recusa a própria caixa, a caixa de um grupo, o solicitante e usuário inativo', async () => {
      const ticket = await f.ticket({ requester: 'req1', group: 'G1' });
      await t.prisma.group.update({
        where: { id: f.G2 },
        data: { inboundEmail: 'cadastros@missaosalesiana.org.br' },
      });
      await t.prisma.user.create({
        data: { email: 'saiu@externo.com.br', name: 'Saiu', active: false },
      });
      for (const to of [
        OWN,
        'cadastros@missaosalesiana.org.br',
        email('req1'),
        'saiu@externo.com.br',
      ]) {
        const res = await forward('ag1', ticket.id, forwardBody({ to: [to] }));
        expect(res.status).toBe(422);
        expect(res.body).toMatchObject({ code: 'VALIDATION_ERROR' });
        expect(String(res.body.message)).toContain(to);
      }
      expect(await outbox()).toEqual([]);
    });

    it('CT-04 mensagem de outro chamado: 422 e nada gravado', async () => {
      const ticket = await f.ticket({ requester: 'req1', group: 'G1' });
      const other = await f.ticket({ requester: 'req2', group: 'G1' });
      const res = await forward(
        'ag1',
        ticket.id,
        forwardBody({ messageIds: [await firstMessage(other.id)] }),
      );
      expect(res.status).toBe(422);
      expect(await messagesOf(ticket.id)).toHaveLength(1);
      expect(await outbox()).toEqual([]);
    });

    it('CT-05 anexos acima do teto: 422 com os tamanhos e nada gravado', async () => {
      const ticket = await f.ticket({ requester: 'req1', group: 'G1' });
      const messageId = await firstMessage(ticket.id);
      await t.prisma.attachment.create({
        data: {
          messageId,
          storageKey: 'nao-existe',
          filename: 'enorme.zip',
          mimeType: 'application/zip',
          sizeBytes: notifications.attachmentLimitBytes + 1,
        },
      });
      const res = await forward('ag1', ticket.id, forwardBody({ messageIds: [messageId] }));
      expect(res.status).toBe(422);
      expect(String(res.body.message)).toMatch(
        /Os anexos somam .* MB; o limite do e-mail é .* MB\./,
      );
      expect(await messagesOf(ticket.id)).toHaveLength(1);
      expect(await outbox()).toEqual([]);
    });

    it('CT-06 chamado fechado: 422 TICKET_CLOSED', async () => {
      const ticket = await f.ticket({ requester: 'req1', group: 'G1', status: 'closed' });
      const res = await forward('ag1', ticket.id, forwardBody());
      expect(res.status).toBe(422);
      expect(res.body).toMatchObject({ code: 'TICKET_CLOSED' });
    });
  });

  describe('e-mail de encaminhamento', () => {
    it('CT-07 assunto, corpo, sem portal, sem Auto-Submitted; ref outbound de encaminhamento', async () => {
      const ticket = await f.ticket({ requester: 'req1', group: 'G1', subject: 'Impressora' });
      await t.prisma.user.update({
        where: { id: f.users.ag1 },
        data: { signatureHtml: '<p>Ana — TI</p>' },
      });
      // #82: a demanda pode estar no texto citado do e-mail original.
      await t.prisma.ticketMessage.updateMany({
        where: { ticketId: ticket.id },
        data: { quotedHtml: '<p>Demanda citada</p>' },
      });
      await t.prisma.attachment.create({
        data: {
          messageId: await firstMessage(ticket.id),
          storageKey: 'termo-aditivo',
          filename: 'termo aditivo 40h.docx',
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          sizeBytes: 1000,
        },
      });
      const res = await forward(
        'ag1',
        ticket.id,
        forwardBody({ messageIds: [await firstMessage(ticket.id)] }),
      );
      expect(res.status).toBe(201);
      const row = await t.prisma.notification.findFirstOrThrow({ where: { template: 'forward' } });
      expect(payloadOf(row)).toMatchObject({ portalUrl: null, signatureHtml: '<p>Ana — TI</p>' });
      // Os anexos das mensagens escolhidas vão junto (RN-04).
      expect(payloadOf(row).attachments).toEqual([
        expect.objectContaining({
          filename: 'termo aditivo 40h.docx',
          storageKey: 'termo-aditivo',
        }),
      ]);

      await notifications.processOutbox();
      const mail = mailer.sent.find((m) => m.to === SUPPLIER)!;
      expect(mail.subject).toBe(`[#${ticket.number}] Impressora`);
      expect(mail.text).toContain('Podem orçar?');
      expect(mail.text).toContain('Ana — TI');
      expect(mail.text).toMatch(/Em .*, req1 escreveu:/);
      expect(mail.text).toContain('Corpo');
      expect(mail.text).toContain('Demanda citada');
      expect(mail.text).toContain(`Mantenha o [#${ticket.number}] no assunto.`);
      expect(mail.text).not.toContain('portal');
      expect(mail.headers['Auto-Submitted']).toBeUndefined();
      const ref = await t.prisma.emailMessageRef.findUniqueOrThrow({
        where: { messageId: mail.messageId },
      });
      expect(ref).toMatchObject({ direction: 'outbound', forward: true });
    });

    it('CT-08 threads separados: forward só com refs de encaminhamento; reply sem nenhuma', async () => {
      const { ticket, messageId: firstForward } = await forwarded();
      await drop(eml({ from: SUPPLIER, inReplyTo: firstForward }));
      await poll();
      const supplierRef = await t.prisma.emailMessageRef.findFirstOrThrow({
        where: { ticketId: ticket.id, direction: 'inbound' },
      });
      await t.prisma.emailMessageRef.create({
        data: {
          messageId: '<do-solicitante@teste.org>',
          ticketId: ticket.id,
          direction: 'inbound',
        },
      });
      await notifications.processOutbox(); // o aviso forward_reply ao responsável
      mailer.sent = [];

      await forward('ag1', ticket.id, forwardBody());
      const reply = await http()
        .post(`/api/tickets/${ticket.id}/messages`)
        .set('Authorization', await as('ag1'))
        .send({ kind: 'public', bodyHtml: '<p>Já pedimos orçamento.</p>' });
      expect(reply.status).toBe(201);
      await notifications.processOutbox();

      const toSupplier = mailer.sent.find((m) => m.to === SUPPLIER)!;
      expect(toSupplier.references).toEqual([firstForward, supplierRef.messageId]);
      const toRequester = mailer.sent.find((m) => m.to === email('req1'))!;
      expect(toRequester.references).toEqual(['<do-solicitante@teste.org>']);
    });
  });

  describe('resposta do externo', () => {
    it('CT-09 com In-Reply-To: nota interna, pending → open, ref de encaminhamento, aviso ao responsável', async () => {
      const { ticket, messageId } = await forwarded('pending');
      await drop(eml({ from: SUPPLIER, inReplyTo: messageId }));
      expect(await poll()).toMatchObject({ processed: 1 });

      const note = (await messagesOf(ticket.id)).at(-1)!;
      expect(note).toMatchObject({ kind: 'internal', via: 'email', forwardReply: true });
      const after = await t.prisma.ticket.findUniqueOrThrow({ where: { id: ticket.id } });
      expect(after.status).toBe('open');
      const event = await t.prisma.ticketEvent.findFirstOrThrow({
        where: { ticketId: ticket.id, type: 'status_changed' },
      });
      expect(event.data).toMatchObject({ from: 'pending', to: 'open', reason: 'forward_reply' });
      const ref = await t.prisma.emailMessageRef.findFirstOrThrow({
        where: { ticketId: ticket.id, direction: 'inbound' },
      });
      expect(ref.forward).toBe(true);
      expect(await outbox()).toEqual([['forward_reply', email('ag1')]]);
    });

    it('CT-10 chamado resolvido: nota interna, status mantido, aviso ao responsável', async () => {
      const { ticket, messageId } = await forwarded('resolved');
      await drop(eml({ from: SUPPLIER, inReplyTo: messageId }));
      await poll();
      expect((await messagesOf(ticket.id)).at(-1)).toMatchObject({ kind: 'internal' });
      const after = await t.prisma.ticket.findUniqueOrThrow({ where: { id: ticket.id } });
      expect(after.status).toBe('resolved');
      expect(await outbox()).toEqual([['forward_reply', email('ag1')]]);
    });

    it('CT-11 só com a tag [#n], de quem recebeu o encaminhamento: entra como nota interna', async () => {
      const { ticket } = await forwarded();
      await drop(eml({ from: SUPPLIER, subject: `Re: [#${ticket.number}] Ticket de teste` }));
      await poll();
      expect(await t.prisma.ticket.count()).toBe(1);
      expect((await messagesOf(ticket.id)).at(-1)).toMatchObject({
        kind: 'internal',
        forwardReply: true,
      });
    });

    it('CT-12 só com a tag [#n], de quem não recebeu encaminhamento: chamado novo', async () => {
      const { ticket } = await forwarded();
      await drop(eml({ from: OTHER, subject: `Re: [#${ticket.number}] Ticket de teste` }));
      await poll();
      expect(await t.prisma.ticket.count()).toBe(2);
      expect(await messagesOf(ticket.id)).toHaveLength(2);
    });

    it('CT-13 encaminhado a um agente: a resposta é nota interna, nada ao solicitante', async () => {
      const { ticket, messageId } = await forwarded('open', 'ag1', email('ag2'));
      await drop(eml({ from: email('ag2'), inReplyTo: messageId }));
      await poll();
      expect((await messagesOf(ticket.id)).at(-1)).toMatchObject({
        kind: 'internal',
        forwardReply: true,
      });
      expect((await outbox()).some(([, to]) => to === email('req1'))).toBe(false);
    });

    it('CT-14 sem responsável: aviso ao grupo', async () => {
      const { messageId } = await forwarded('open', null);
      await drop(eml({ from: SUPPLIER, inReplyTo: messageId }));
      await poll();
      expect(await outbox()).toEqual([['forward_reply', email('ag1')]]);
    });

    it('CT-15 chamado fechado: chamado novo ligado ao anterior', async () => {
      const { ticket, messageId } = await forwarded();
      await t.prisma.ticket.update({ where: { id: ticket.id }, data: { status: 'closed' } });
      await drop(eml({ from: SUPPLIER, inReplyTo: messageId }));
      await poll();
      const created = await t.prisma.ticket.findFirstOrThrow({ where: { NOT: { id: ticket.id } } });
      const event = await t.prisma.ticketEvent.findFirstOrThrow({
        where: { ticketId: created.id, type: 'created' },
      });
      expect(event.data).toMatchObject({ relatedTicketId: ticket.id });
    });
  });

  it('CT-16 o solicitante não vê a nota, a resposta, os campos nem o evento', async () => {
    const { ticket, messageId } = await forwarded('pending');
    await drop(eml({ from: SUPPLIER, inReplyTo: messageId }));
    await poll();

    const res = await http()
      .get(`/api/tickets/${ticket.id}`)
      .set('Authorization', await as('req1'));
    expect(res.status).toBe(200);
    const detail = detailOf(res);
    expect(detail.messages).toHaveLength(1);
    expect(detail.messages[0]).not.toHaveProperty('forwardTo');
    expect(detail.messages[0]).not.toHaveProperty('forwardReply');
    expect(detail.events.map((e) => e.type)).not.toContain('forwarded');
    expect(
      detail.events.some((e) => e.type === 'status_changed' && e.data.reason === 'forward_reply'),
    ).toBe(false);

    const agent = detailOf(
      await http()
        .get(`/api/tickets/${ticket.id}`)
        .set('Authorization', await as('ag1')),
    );
    expect(agent.messages.map((m) => m.forwardReply)).toEqual([false, false, true]);
  });
});
