-- T41: encaminhar chamado para e-mail externo.
-- Destinatários na nota interna que encaminhou e marca da nota que veio da resposta.
ALTER TABLE "ticket_messages" ADD COLUMN "forward_to" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN "forward_reply" BOOLEAN NOT NULL DEFAULT false;

-- Refs da conversa de encaminhamento, separadas do thread do solicitante.
ALTER TABLE "email_message_refs" ADD COLUMN "forward" BOOLEAN NOT NULL DEFAULT false;
