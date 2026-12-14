-- When the provider data behind a strategy row was read. Each writer stamps the
-- moment its provider request started, and a write applies only when its stamp
-- is at least as new as the stored one, so a slow response can never replace
-- figures read after it.
--
-- metrics_observed_at covers the volatile figures (rate, TVL, holders) that the
-- catalogue sync and the metrics refresh both write. catalogue_observed_at
-- covers what only the catalogue sync writes: identity, status and delisting.
--
-- Both are nullable with no default, so adding them rewrites nothing. The
-- previous revision neither reads nor writes them. A NULL stamp means no
-- stamped observation yet: writes treat it as older than any stamp, and
-- mainnet deposit admission treats NULL figures as stale.
ALTER TABLE earn_strategies ADD COLUMN metrics_observed_at TIMESTAMPTZ;
ALTER TABLE earn_strategies ADD COLUMN catalogue_observed_at TIMESTAMPTZ;

-- figures_status holds whether the figures can be admitted on
-- (EARN_STRATEGY_FIGURE_STATUSES). A row the metrics refresh covers is inserted
-- awaiting_metrics and becomes observed only through a metrics read that
-- started after figures_awaiting_since, the moment it entered that state.
-- The constant default fills existing rows and rows the previous revision
-- inserts without a rewrite.
ALTER TABLE earn_strategies ADD COLUMN figures_status TEXT NOT NULL DEFAULT 'observed';
ALTER TABLE earn_strategies ADD COLUMN figures_awaiting_since TIMESTAMPTZ;
