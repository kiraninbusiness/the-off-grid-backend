-- The Off Grid: product questions & answers
-- Version: 20261201_002. Additive and idempotent. Apply to a Neon STAGING branch first (see README.md).
-- Until applied, /api/qa/* answers 503 and the mobile app simply hides the Q&A section.
BEGIN;

CREATE TABLE IF NOT EXISTS public.product_questions (
  id SERIAL PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  question TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'published' CHECK (status IN ('published','hidden')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS product_questions_product_idx ON public.product_questions(product_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS product_questions_user_idx ON public.product_questions(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.product_answers (
  id SERIAL PRIMARY KEY,
  question_id INTEGER NOT NULL REFERENCES public.product_questions(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES public.users(id) ON DELETE SET NULL,
  is_staff BOOLEAN NOT NULL DEFAULT FALSE,
  verified_buyer BOOLEAN NOT NULL DEFAULT FALSE,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'published' CHECK (status IN ('published','hidden')),
  helpful_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS product_answers_question_idx ON public.product_answers(question_id, status);

CREATE TABLE IF NOT EXISTS public.product_answer_votes (
  answer_id INTEGER NOT NULL REFERENCES public.product_answers(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (answer_id, user_id)
);

COMMIT;
-- Rollback: DROP TABLE IF EXISTS public.product_answer_votes, public.product_answers, public.product_questions;
