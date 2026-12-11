import { describe, expect, it } from 'vitest';
import { checkRecipients } from './recipients.ts';

describe('checkRecipients (T41)', () => {
  it('normaliza para minúsculas', () => {
    expect(checkRecipients([' A@X.com '])).toEqual({ to: ['a@x.com'], error: undefined });
  });

  it('acusa vazio, inválido e mais de 5', () => {
    expect(checkRecipients([]).error).toBe('Informe ao menos um e-mail');
    expect(checkRecipients(['a@x.com', 'nada']).error).toBe('E-mail inválido: nada');
    const six = Array.from({ length: 6 }, (_, i) => `p${i}@x.com`);
    expect(checkRecipients(six).error).toBe('Encaminhe para no máximo 5 e-mails');
  });
});
