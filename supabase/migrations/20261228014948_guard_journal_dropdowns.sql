-- Guard custom journal data on updates from pre-dropdown clients.
-- Existing rows, ownership rules and the server timestamp trigger stay intact.
create or replace function public.guard_journal_dropdowns()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $guard$
declare
  previous jsonb;
  incoming jsonb;
  protected boolean;
  observed text;
begin
  if tg_argv[0] = 'trades' then
    previous := old.extra;
    incoming := new.extra;
    protected := previous ?| array['listValues','personalRatingLabel','planFollowedLabel'];
  else
    previous := old.data;
    incoming := new.data;
    protected := exists (
      select 1 from pg_catalog.jsonb_object_keys(previous) as entry(k)
      where k like 'custom:%' or k in ('_long','_short','_hidden')
    );
  end if;

  observed := incoming ->> '__journalBase';
  if protected and (
    observed is null or observed::timestamptz is distinct from old.updated_at
  ) then
    raise exception using errcode = '23514',
      message = 'Journal update blocked. Refresh the app and review the latest cloud data.';
  end if;
  if incoming ? '__journalBase' then
    if tg_argv[0] = 'trades' then
      new.extra := incoming - '__journalBase';
    else
      new.data := incoming - '__journalBase';
    end if;
  end if;
  return new;
end
$guard$;

revoke all on function public.guard_journal_dropdowns() from public, anon, authenticated;

drop trigger if exists journal_dropdown_guard on public.trades;
create trigger journal_dropdown_guard before update on public.trades
for each row execute function public.guard_journal_dropdowns('trades');

drop trigger if exists journal_dropdown_guard on public.lists;
create trigger journal_dropdown_guard before update on public.lists
for each row execute function public.guard_journal_dropdowns('lists');
