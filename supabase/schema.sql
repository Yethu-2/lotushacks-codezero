create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  email text,
  display_name text,
  role text not null default 'student' check (role in ('student', 'teacher')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.profiles
  add column if not exists bio text,
  add column if not exists accent text,
  add column if not exists specialty text,
  add column if not exists tags text[] not null default '{}'::text[],
  add column if not exists rating numeric not null default 4.9,
  add column if not exists availability_kind text not null default 'live' check (availability_kind in ('live', 'soon')),
  add column if not exists availability_minutes int not null default 0,
  add column if not exists avatar_url text,
  add column if not exists dream_university text,
  add column if not exists country text not null default 'Global',
  add column if not exists exam_date date,
  add column if not exists target_band numeric,
  add column if not exists cefr_level text;

alter table public.profiles enable row level security;

create policy "Profiles are viewable by owner"
on public.profiles
for select
using (auth.uid() = id);

create policy "Teacher profiles are viewable by authenticated users"
on public.profiles
for select
to authenticated
using (role = 'teacher' or auth.uid() = id);

create policy "Teacher profiles are viewable by anyone"
on public.profiles
for select
to anon
using (role = 'teacher');

create policy "Teacher profiles are viewable by everyone"
on public.profiles
for select
using (role = 'teacher' or auth.uid() = id);

create policy "Profiles are insertable by owner"
on public.profiles
for insert
with check (auth.uid() = id);

create policy "Profiles are updatable by owner"
on public.profiles
for update
using (auth.uid() = id);

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  desired_role text;
  desired_name text;
begin
  desired_role := coalesce(new.raw_user_meta_data->>'role', 'student');
  if desired_role not in ('student', 'teacher') then
    desired_role := 'student';
  end if;
  desired_name := nullif(trim(coalesce(new.raw_user_meta_data->>'full_name', new.raw_user_meta_data->>'name', '')), '');

  insert into public.profiles (id, email, display_name, role)
  values (new.id, new.email, desired_name, desired_role)
  on conflict (id) do update
  set email = excluded.email,
      display_name = coalesce(excluded.display_name, public.profiles.display_name),
      role = excluded.role,
      updated_at = now();

  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
after insert on auth.users
for each row execute procedure public.handle_new_user();

create extension if not exists pgcrypto;

create table if not exists public.consult_requests (
  id uuid primary key default gen_random_uuid(),
  tutor_id uuid not null references public.profiles (id) on delete cascade,
  tutor_name text,
  student_id uuid not null references auth.users (id) on delete cascade,
  student_email text,
  student_name text,
  status text not null default 'pending' check (status in ('pending', 'accepted', 'rejected')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.consult_requests enable row level security;

create policy "Students can create consult requests"
on public.consult_requests
for insert
to authenticated
with check (auth.uid() = student_id);

create policy "Participants can view consult requests"
on public.consult_requests
for select
to authenticated
using (auth.uid() = student_id or auth.uid() = tutor_id);

create policy "Tutors can update consult request status"
on public.consult_requests
for update
to authenticated
using (auth.uid() = tutor_id)
with check (auth.uid() = tutor_id);

create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists profiles_set_updated_at on public.profiles;
create trigger profiles_set_updated_at
before update on public.profiles
for each row execute procedure public.set_updated_at();

drop trigger if exists consult_requests_set_updated_at on public.consult_requests;
create trigger consult_requests_set_updated_at
before update on public.consult_requests
for each row execute procedure public.set_updated_at();

create or replace function public.is_teacher_of_student(teacher_id uuid, student_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.consult_requests r
    where r.tutor_id = teacher_id
      and r.student_id = student_id
      and r.status = 'accepted'
  );
$$;

create table if not exists public.practice_attempts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  skill text not null check (skill in ('speaking', 'reading', 'listening', 'writing')),
  level text,
  source_mode text,
  duration_seconds int,
  prompt jsonb,
  answers jsonb,
  result jsonb,
  score_band numeric,
  score_percent int,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.practice_attempts enable row level security;

create policy "Users can insert own attempts"
on public.practice_attempts
for insert
to authenticated
with check (auth.uid() = user_id);

create policy "Users can view own attempts"
on public.practice_attempts
for select
to authenticated
using (auth.uid() = user_id);

create policy "Teachers can view student attempts for accepted consults"
on public.practice_attempts
for select
to authenticated
using (public.is_teacher_of_student(auth.uid(), user_id));

create policy "Users can delete own attempts"
on public.practice_attempts
for delete
to authenticated
using (auth.uid() = user_id);

drop trigger if exists practice_attempts_set_updated_at on public.practice_attempts;
create trigger practice_attempts_set_updated_at
before update on public.practice_attempts
for each row execute procedure public.set_updated_at();

create index if not exists practice_attempts_user_created_idx
on public.practice_attempts (user_id, created_at desc);

create index if not exists practice_attempts_skill_created_idx
on public.practice_attempts (skill, created_at desc);

create table if not exists public.leaderboard_entries (
  user_id uuid primary key references auth.users (id) on delete cascade,
  display_name text,
  country text not null default 'Global',
  power_score int not null default 0,
  weekly_score int not null default 0,
  band_prediction numeric,
  updated_at timestamptz not null default now()
);

alter table public.leaderboard_entries enable row level security;

create policy "Leaderboard is viewable by anyone"
on public.leaderboard_entries
for select
using (true);

create policy "Users can upsert own leaderboard entry"
on public.leaderboard_entries
for insert
to authenticated
with check (auth.uid() = user_id);

create policy "Users can update own leaderboard entry"
on public.leaderboard_entries
for update
to authenticated
using (auth.uid() = user_id)
with check (auth.uid() = user_id);

create index if not exists leaderboard_entries_power_idx
on public.leaderboard_entries (power_score desc);

create index if not exists leaderboard_entries_weekly_idx
on public.leaderboard_entries (weekly_score desc);

insert into storage.buckets (id, name, public)
values ('avatars', 'avatars', true)
on conflict (id) do update set public = true;

create policy "Avatar images are publicly readable"
on storage.objects
for select
using (bucket_id = 'avatars');

create policy "Users can upload avatar images"
on storage.objects
for insert
to authenticated
with check (
  bucket_id = 'avatars'
  and auth.uid() = owner
  and name like (auth.uid()::text || '/%')
);

create policy "Users can update avatar images"
on storage.objects
for update
to authenticated
using (bucket_id = 'avatars' and auth.uid() = owner)
with check (bucket_id = 'avatars' and auth.uid() = owner);

create policy "Users can delete avatar images"
on storage.objects
for delete
to authenticated
using (bucket_id = 'avatars' and auth.uid() = owner);

insert into storage.buckets (id, name, public)
values ('quest_uploads', 'quest_uploads', true)
on conflict (id) do update set public = true;

create policy "Quest uploads are publicly readable"
on storage.objects
for select
using (bucket_id = 'quest_uploads');

create policy "Users can upload quest images"
on storage.objects
for insert
to authenticated
with check (
  bucket_id = 'quest_uploads'
  and auth.uid() = owner
  and name like (auth.uid()::text || '/%')
);

create policy "Users can update quest images"
on storage.objects
for update
to authenticated
using (bucket_id = 'quest_uploads' and auth.uid() = owner)
with check (bucket_id = 'quest_uploads' and auth.uid() = owner);

create policy "Users can delete quest images"
on storage.objects
for delete
to authenticated
using (bucket_id = 'quest_uploads' and auth.uid() = owner);

create table if not exists public.teacher_student_notes (
  id uuid primary key default gen_random_uuid(),
  teacher_id uuid not null references public.profiles (id) on delete cascade,
  student_id uuid not null references auth.users (id) on delete cascade,
  note text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.teacher_student_notes enable row level security;

create policy "Teachers can write notes for their students"
on public.teacher_student_notes
for insert
to authenticated
with check (
  auth.uid() = teacher_id
  and public.is_teacher_of_student(auth.uid(), student_id)
);

create policy "Teachers can update their notes"
on public.teacher_student_notes
for update
to authenticated
using (auth.uid() = teacher_id)
with check (auth.uid() = teacher_id);

create policy "Participants can view notes"
on public.teacher_student_notes
for select
to authenticated
using (auth.uid() = teacher_id or auth.uid() = student_id);

drop trigger if exists teacher_student_notes_set_updated_at on public.teacher_student_notes;
create trigger teacher_student_notes_set_updated_at
before update on public.teacher_student_notes
for each row execute procedure public.set_updated_at();

create index if not exists teacher_student_notes_teacher_student_idx
on public.teacher_student_notes (teacher_id, student_id, created_at desc);

create table if not exists public.quest_completions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  quest_id text not null,
  quest_date date not null default current_date,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, quest_id, quest_date)
);

alter table public.quest_completions enable row level security;

create policy "Users can view own quest completions"
on public.quest_completions
for select
to authenticated
using (auth.uid() = user_id);

create policy "Users can insert own quest completions"
on public.quest_completions
for insert
to authenticated
with check (auth.uid() = user_id);

create policy "Users can update own quest completions"
on public.quest_completions
for update
to authenticated
using (auth.uid() = user_id)
with check (auth.uid() = user_id);

create policy "Teachers can view quest completions for accepted consults"
on public.quest_completions
for select
to authenticated
using (public.is_teacher_of_student(auth.uid(), user_id));

drop trigger if exists quest_completions_set_updated_at on public.quest_completions;
create trigger quest_completions_set_updated_at
before update on public.quest_completions
for each row execute procedure public.set_updated_at();

create index if not exists quest_completions_user_date_idx
on public.quest_completions (user_id, quest_date desc);

create table if not exists public.consult_sessions (
  id uuid primary key default gen_random_uuid(),
  tutor_id uuid not null references public.profiles (id) on delete cascade,
  student_id uuid not null references auth.users (id) on delete cascade,
  consult_request_id uuid references public.consult_requests (id) on delete set null,
  channel_name text not null,
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.consult_sessions enable row level security;

create policy "Tutors can create sessions"
on public.consult_sessions
for insert
to authenticated
with check (auth.uid() = tutor_id and public.is_teacher_of_student(auth.uid(), student_id));

create policy "Participants can view sessions"
on public.consult_sessions
for select
to authenticated
using (auth.uid() = tutor_id or auth.uid() = student_id);

create policy "Tutors can update their sessions"
on public.consult_sessions
for update
to authenticated
using (auth.uid() = tutor_id)
with check (auth.uid() = tutor_id);

drop trigger if exists consult_sessions_set_updated_at on public.consult_sessions;
create trigger consult_sessions_set_updated_at
before update on public.consult_sessions
for each row execute procedure public.set_updated_at();

create index if not exists consult_sessions_tutor_started_idx
on public.consult_sessions (tutor_id, started_at desc);

create index if not exists consult_sessions_student_started_idx
on public.consult_sessions (student_id, started_at desc);
