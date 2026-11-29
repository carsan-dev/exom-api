-- Monthly egress budget of the media fallback (plan media-fallback-api, MF-D6).
-- Additive only: one new table, no data written and no existing object touched.
-- Withdrawal: DROP TABLE "media_fallback_usage"; (only the budget counter is lost).

-- CreateTable
CREATE TABLE "media_fallback_usage" (
    "month" VARCHAR(7) NOT NULL,
    "bytes" BIGINT NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "media_fallback_usage_pkey" PRIMARY KEY ("month"),
    CONSTRAINT "media_fallback_usage_month_check" CHECK ("month" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
    CONSTRAINT "media_fallback_usage_bytes_check" CHECK ("bytes" >= 0)
);
