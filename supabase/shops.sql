-- Wreckly: repair shops, body shops and dealers that source parts through us (B2B)
create table if not exists shops (
  id          bigserial primary key,
  created_at  timestamptz not null default now(),
  company     text not null,
  contact     text,
  email       text not null,
  phone       text not null,
  city        text,
  shop_type   text,
  notes       text,
  source      text default 'signup',
  sms_ok      boolean not null default true,
  active      boolean not null default true
);
create index if not exists shops_phone_idx on shops (phone);
alter table shops enable row level security;
