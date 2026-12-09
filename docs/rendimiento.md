# Rendimiento (admin)

Vista en `/admin/rendimiento` para ver qué funciona en cada post social publicado de GAVEHO.

## Datos

| Fuente | Uso |
| --- | --- |
| `gaveho_social_posts` | Posts `published` (cuenta, fecha, tipo, caption, permalink, media) |
| `gaveho_social_post_insights` | Snapshots de métricas en el tiempo (`ok` / `error` / `skipped`) |
| `gaveho_content_log` | Tema, categoría, resumen («¿Y si…?»), notas, `blog_url` (join por path `ilike` + normalize) |

Migración: `supabase/migrations/20261209120000_gaveho_social_post_insights.sql`
(incluye vista `…_latest`, lock RPCs, `gaveho_list_uncaptured_published_posts`,
y `gaveho_purge_old_insights_snapshots`).

## Sync

- Cron: `/api/internal/social-insights-sync` — `0 11 * * *` UTC, auth `CRON_SECRET`.
- Manual: `POST /api/admin/social/insights-sync` (admin session).
- Historial por fila: `GET /api/admin/social/insights-history?post_id=` (lazy, máx. 30).
- Lógica: `src/lib/social/insights-sync.ts` (inyectable / testeable).
- Instagram: Graph insights vía `fetchInstagramMediaInsights` (`instagram_business_manage_insights`).
- TikTok: no se consulta; filas `skipped` / `unsupported_platform`.
- Retención: al final de cada sync se llama `gaveho_purge_old_insights_snapshots`
  (borra snapshots con más de 365 días, conservando siempre el más reciente por post;
  fallo de purge no falla el sync).

## Permisos

Si falta `instagram_business_manage_insights`, la UI muestra un aviso por cuenta y el sync
deja de llamar a Meta para esa cuenta tras el primer error fatal (token o permiso).
