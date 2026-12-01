-- The Off Grid: "helpful" votes on reviews
-- Version: 20261201_003. Additive and idempotent. Apply to a Neon STAGING branch first (see README.md).
-- Until applied, reviews still load (helpful counts read 0) and POST /api/reviews/:id/helpful answers 503.
BEGIN;
CREATE TABLE IF NOT EXISTS public.review_votes (
  review_id INTEGER NOT NULL REFERENCES public.reviews(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (review_id, user_id)
);
CREATE INDEX IF NOT EXISTS review_votes_review_idx ON public.review_votes(review_id);
COMMIT;
-- Rollback: DROP TABLE IF EXISTS public.review_votes;
