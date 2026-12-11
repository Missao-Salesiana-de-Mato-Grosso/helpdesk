import { ActionIcon, Alert, Button, Group, Menu, Stack, Tabs, TagsInput } from '@mantine/core';
import {
  FORWARD_MAX_RECIPIENTS,
  firstName,
  type CannedVariables,
  type CreateMessageInput,
  type TicketDetail,
  type TicketStatus,
} from '@helpdesk/shared';
import { useRef, useState } from 'react';
import { useMe } from '../../auth/useMe.ts';
import { HtmlEditor, type HtmlEditorHandle } from '../../components/HtmlEditor.tsx';
import { AttachmentPicker } from '../attachments/AttachmentPicker.tsx';
import { useInlineImages, withInlineImages } from '../attachments/inline-images.ts';
import { CannedResponsePicker } from '../canned-responses/CannedResponsePicker.tsx';
import { STATUS_LABEL } from '../tickets/format.ts';
import { useForwardTicket, useReply } from '../tickets/queries.ts';
import { checkRecipients, publicMessageIds } from './recipients.ts';

const SEND_AND: readonly TicketStatus[] = ['pending', 'resolved'];

export interface AgentComposerProps {
  ticket: TicketDetail;
  onError: (error: Error) => void;
  onCompanyRequired: () => void;
}

/**
 * Abas "Resposta" e "Nota interna" (T12). Cada aba guarda o próprio rascunho e aceita respostas
 * prontas (T26), inseridas na posição do cursor. A nota com e-mails externos sai como
 * encaminhamento (T41, #80).
 */
export function AgentComposer({ ticket, onError, onCompanyRequired }: AgentComposerProps) {
  const reply = useReply(ticket.id);
  const forward = useForwardTicket(ticket.id);
  const sending = reply.isPending || forward.isPending;
  const { data: me } = useMe();
  const replyEditor = useRef<HtmlEditorHandle>(null);
  const noteEditor = useRef<HtmlEditorHandle>(null);
  const variables: CannedVariables = {
    solicitante: firstName(ticket.requester.name),
    numero: `#${ticket.number}`,
    agente: firstName(me?.name ?? ''),
  };
  const [tab, setTab] = useState<'reply' | 'note'>('reply');
  const [replyHtml, setReplyHtml] = useState('');
  const [noteHtml, setNoteHtml] = useState('');
  const [replyFiles, setReplyFiles] = useState<File[]>([]);
  const [noteFiles, setNoteFiles] = useState<File[]>([]);
  const [emptyTab, setEmptyTab] = useState<'reply' | 'note' | null>(null);
  const [noteTo, setNoteTo] = useState<string[]>([]);
  const [noteToError, setNoteToError] = useState<string>();
  const replyImages = useInlineImages();
  const noteImages = useInlineImages();

  if (ticket.status === 'closed') {
    return (
      <Alert color="gray" title="Este chamado está fechado">
        Ele não recebe mais respostas nem notas.
      </Alert>
    );
  }

  const submit = (kind: 'public' | 'internal', status?: TicketStatus) => {
    const bodyHtml = kind === 'public' ? replyHtml : noteHtml;
    const which = kind === 'public' ? 'reply' : 'note';
    if (bodyHtml === '') {
      setEmptyTab(which);
      return;
    }
    if (status === 'resolved' && ticket.company === null) {
      onCompanyRequired();
      return;
    }
    // #80: nota com e-mails externos é um encaminhamento (T41).
    const recipients = kind === 'internal' && noteTo.length > 0 ? checkRecipients(noteTo) : null;
    setNoteToError(recipients?.error);
    if (recipients?.error) return;
    setEmptyTab(null);
    const images = kind === 'public' ? replyImages : noteImages;
    const upload = images.collect(bodyHtml);
    if (recipients) {
      forward.mutate(
        {
          // #82: o histórico público vai junto, com anexos e texto citado.
          data: withInlineImages(
            {
              to: recipients.to,
              bodyHtml,
              messageIds: publicMessageIds(ticket.messages),
              version: ticket.version,
            },
            upload,
          ),
          files: noteFiles,
          inline: upload.inline,
        },
        {
          onSuccess: () => {
            images.clear();
            setNoteHtml('');
            setNoteFiles([]);
            setNoteTo([]);
          },
          onError,
        },
      );
      return;
    }
    const body: CreateMessageInput = withInlineImages(
      status ? { kind, bodyHtml, status, version: ticket.version } : { kind, bodyHtml },
      upload,
    );
    reply.mutate(
      { data: body, files: kind === 'public' ? replyFiles : noteFiles, inline: upload.inline },
      {
        onSuccess: () => {
          images.clear();
          if (kind === 'public') {
            setReplyHtml('');
            setReplyFiles([]);
          } else {
            setNoteHtml('');
            setNoteFiles([]);
          }
        },
        onError,
      },
    );
  };

  const emptyError = (which: 'reply' | 'note') =>
    emptyTab === which ? 'Escreva a mensagem' : undefined;

  return (
    <Tabs value={tab} onChange={(value) => setTab(value === 'note' ? 'note' : 'reply')}>
      <Tabs.List>
        <Tabs.Tab value="reply">Resposta</Tabs.Tab>
        <Tabs.Tab value="note">Nota interna</Tabs.Tab>
      </Tabs.List>

      <Tabs.Panel value="reply" pt="sm">
        <Stack>
          <CannedResponsePicker
            variables={variables}
            onPick={(html) => replyEditor.current?.insertHtml(html)}
            disabled={sending}
          />
          <HtmlEditor
            label="Resposta ao solicitante"
            value={replyHtml}
            onChange={setReplyHtml}
            error={emptyError('reply')}
            disabled={sending}
            handleRef={replyEditor}
            images={replyImages}
          />
          <AttachmentPicker files={replyFiles} onChange={setReplyFiles} disabled={sending} />
          <Group justify="flex-end" gap={4}>
            <Button onClick={() => submit('public')} loading={sending}>
              Enviar
            </Button>
            <Menu position="bottom-end">
              <Menu.Target>
                <ActionIcon
                  size="lg"
                  variant="filled"
                  aria-label="Enviar e mudar a situação"
                  disabled={sending}
                >
                  ▾
                </ActionIcon>
              </Menu.Target>
              <Menu.Dropdown>
                {SEND_AND.filter((status) => status !== ticket.status).map((status) => (
                  <Menu.Item key={status} onClick={() => submit('public', status)}>
                    Enviar e marcar como {STATUS_LABEL[status]}
                  </Menu.Item>
                ))}
              </Menu.Dropdown>
            </Menu>
          </Group>
        </Stack>
      </Tabs.Panel>

      <Tabs.Panel value="note" pt="sm">
        <Stack>
          <CannedResponsePicker
            variables={variables}
            onPick={(html) => noteEditor.current?.insertHtml(html)}
            disabled={sending}
          />
          <HtmlEditor
            label="Nota interna (só a equipe vê)"
            value={noteHtml}
            onChange={setNoteHtml}
            error={emptyError('note')}
            disabled={sending}
            handleRef={noteEditor}
            images={noteImages}
          />
          <AttachmentPicker files={noteFiles} onChange={setNoteFiles} disabled={sending} />
          <TagsInput
            label="Enviar também para (e-mails externos)"
            description={`Opcional, até ${FORWARD_MAX_RECIPIENTS}. A nota sai por e-mail com o histórico do chamado e os anexos; a resposta volta para cá como nota interna.`}
            placeholder="fornecedor@empresa.com.br"
            value={noteTo}
            onChange={setNoteTo}
            maxTags={FORWARD_MAX_RECIPIENTS}
            splitChars={[',', ';', ' ']}
            acceptValueOnBlur
            clearable
            error={noteToError}
            disabled={sending}
          />
          <Group justify="flex-end">
            <Button color="yellow" onClick={() => submit('internal')} loading={sending}>
              {noteTo.length > 0 ? 'Salvar nota e enviar' : 'Salvar nota'}
            </Button>
          </Group>
        </Stack>
      </Tabs.Panel>
    </Tabs>
  );
}
