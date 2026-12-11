import { describe, expect, it } from 'vitest';
import { checkRecipients, publicMessageIds } from './recipients.ts';

describe('publicMessageIds (#82)', () => {
  it('só as públicas, na ordem', () => {
    expect(
      publicMessageIds([
        { id: 'a', kind: 'public' },
        { id: 'b', kind: 'internal' },
        { id: 'c', kind: 'public' },
      ]),
    ).toEqual(['a', 'c']);
  });
});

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
