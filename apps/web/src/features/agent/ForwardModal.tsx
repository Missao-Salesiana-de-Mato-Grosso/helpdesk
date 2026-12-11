import { Alert, Button, Checkbox, Group, Modal, Stack, TagsInput, Text } from '@mantine/core';
import { FORWARD_MAX_RECIPIENTS, type TicketDetail, type TicketMessage } from '@helpdesk/shared';
import { useState } from 'react';
import { HtmlEditor } from '../../components/HtmlEditor.tsx';
import { AttachmentPicker } from '../attachments/AttachmentPicker.tsx';
import { useInlineImages, withInlineImages } from '../attachments/inline-images.ts';
import { formatDateTime } from '../tickets/format.ts';
import { useForwardTicket } from '../tickets/queries.ts';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Primeiras palavras do corpo, para reconhecer a mensagem na lista. */
function preview(message: TicketMessage): string {
  const text = new DOMParser().parseFromString(message.bodyHtml, 'text/html').body.textContent;
  const clean = (text ?? '').replace(/\s+/g, ' ').trim();
  return clean.length > 80 ? `${clean.slice(0, 80)}…` : clean;
}

export interface ForwardModalProps {
  ticket: TicketDetail;
  opened: boolean;
  onClose: () => void;
}

/**
 * T41: encaminha o chamado para até 5 e-mails externos, com um texto, as mensagens escolhidas e
 * arquivos novos. Fica registrado como nota interna; a resposta volta ao chamado.
 */
export function ForwardModal({ ticket, opened, onClose }: ForwardModalProps) {
  const send = useForwardTicket(ticket.id);
  const images = useInlineImages();
  const [to, setTo] = useState<string[]>([]);
  const [bodyHtml, setBodyHtml] = useState('');
  const [messageIds, setMessageIds] = useState<string[]>([]);
  const [files, setFiles] = useState<File[]>([]);
  const [errors, setErrors] = useState<{ to?: string; body?: string; api?: string }>({});

  const reset = () => {
    setTo([]);
    setBodyHtml('');
    setMessageIds([]);
    setFiles([]);
    setErrors({});
    images.clear();
  };

  const submit = () => {
    const recipients = to.map((email) => email.trim().toLowerCase());
    const invalid = recipients.find((email) => !EMAIL.test(email));
    const next = {
      to:
        recipients.length === 0
          ? 'Informe ao menos um e-mail'
          : invalid
            ? `E-mail inválido: ${invalid}`
            : undefined,
      body: bodyHtml === '' ? 'Escreva a mensagem' : undefined,
    };
    setErrors(next);
    if (next.to || next.body) return;
    const upload = images.collect(bodyHtml);
    // Na ordem da conversa, como o e-mail vai mostrar.
    const ordered = ticket.messages.filter((m) => messageIds.includes(m.id)).map((m) => m.id);
    send.mutate(
      {
        data: withInlineImages(
          { to: recipients, bodyHtml, messageIds: ordered, version: ticket.version },
          upload,
        ),
        files,
        inline: upload.inline,
      },
      {
        onSuccess: () => {
          reset();
          onClose();
        },
        onError: (error) => setErrors({ api: error.message }),
      },
    );
  };

  return (
    <Modal opened={opened} onClose={onClose} title="Encaminhar chamado" size="xl">
      <Stack>
        <Text size="sm" c="dimmed">
          O e-mail sai pela caixa do suporte. A resposta volta para este chamado como nota interna:
          o solicitante não vê o encaminhamento nem a resposta.
        </Text>
        {errors.api && (
          <Alert color="red" title="Não foi possível encaminhar">
            {errors.api}
          </Alert>
        )}
        <TagsInput
          label="Para"
          description={`Até ${FORWARD_MAX_RECIPIENTS} e-mails. Tecle Enter ou vírgula entre eles.`}
          placeholder="fornecedor@empresa.com.br"
          value={to}
          onChange={setTo}
          maxTags={FORWARD_MAX_RECIPIENTS}
          splitChars={[',', ';', ' ']}
          acceptValueOnBlur
          clearable
          error={errors.to}
          disabled={send.isPending}
          required
        />
        <HtmlEditor
          label="Mensagem"
          value={bodyHtml}
          onChange={setBodyHtml}
          error={errors.body}
          disabled={send.isPending}
          images={images}
          required
        />
        <Checkbox.Group
          label="Mensagens do chamado que vão junto"
          description="Os anexos e as imagens dessas mensagens também vão no e-mail."
          value={messageIds}
          onChange={setMessageIds}
        >
          <Stack gap={6} mt="xs">
            {ticket.messages.map((message) => (
              <Checkbox
                key={message.id}
                value={message.id}
                disabled={send.isPending}
                label={`${message.author.name} · ${formatDateTime(message.createdAt)}${
                  message.kind === 'internal' ? ' · nota interna' : ''
                } — ${preview(message)}`}
              />
            ))}
          </Stack>
        </Checkbox.Group>
        <AttachmentPicker files={files} onChange={setFiles} disabled={send.isPending} />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose} disabled={send.isPending}>
            Cancelar
          </Button>
          <Button onClick={submit} loading={send.isPending}>
            Encaminhar
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}
