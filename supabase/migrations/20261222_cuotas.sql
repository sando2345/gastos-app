-- Una compra en cuotas son varios movimientos con el mismo grupo, uno por cuota.
-- installment_due es el cierre estimado en que se cobra; period_id queda vacío hasta que ese período exista.
alter table public.transactions
  add column if not exists installment_group uuid,
  add column if not exists installment_number int,
  add column if not exists installment_total int,
  add column if not exists installment_due date;
create index if not exists idx_transactions_installments on public.transactions (user_id, installment_group) where installment_group is not null;
