-- Dashboard page openings (D527). Additive only.
--
-- One row per UTC day and page: how many times anybody on this install opened that dashboard page.
-- `page` is a fixed key from `usagePageKeys` (`@yoal/contracts`), never a URL or a name. There is
-- deliberately no user, organisation or time of day, so nobody's use can be read back from it.
CREATE TABLE IF NOT EXISTS page_openings (
  day TEXT NOT NULL,
  page TEXT NOT NULL,
  opens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, page)
);
