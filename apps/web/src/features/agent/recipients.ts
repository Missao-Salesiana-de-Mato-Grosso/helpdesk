import { FORWARD_MAX_RECIPIENTS } from '@helpdesk/shared';

/** #82: por padrão o encaminhamento leva o histórico público (com anexos e texto citado). */
export const publicMessageIds = (messages: readonly { id: string; kind: string }[]): string[] =>
  messages.filter((m) => m.kind === 'public').map((m) => m.id);

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * T41: destinatários do encaminhamento, em minúsculas, e o erro a mostrar no campo (`undefined`
 * quando estão bons). A API valida de novo (RN-02).
 */
export function checkRecipients(values: readonly string[]): {
  to: string[];
  error: string | undefined;
} {
  const to = values.map((email) => email.trim().toLowerCase());
  const invalid = to.find((email) => !EMAIL.test(email));
  const error =
    to.length === 0
      ? 'Informe ao menos um e-mail'
      : invalid
        ? `E-mail inválido: ${invalid}`
        : to.length > FORWARD_MAX_RECIPIENTS
          ? `Encaminhe para no máximo ${FORWARD_MAX_RECIPIENTS} e-mails`
          : undefined;
  return { to, error };
}
