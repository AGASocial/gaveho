-- Stable Instagram reel thumbnails for admin Rendimiento.
-- Meta Graph `thumbnail_url` CDN links expire; we copy JPEGs into gaveho-social
-- under thumbnails/<post_id>.jpg (NOT agent/ — orphan cleanup only deletes agent/).
-- Additive only. Apply before deploy so sync/UI can read/write the column.

alter table public.gaveho_social_posts
  add column if not exists thumbnail_url text;

comment on column public.gaveho_social_posts.thumbnail_url is
  'Stable public URL of a stored Instagram reel thumbnail (gaveho-social/thumbnails/<post_id>.jpg).';
