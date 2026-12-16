-- More kinds of repository build (D392, D395–D396). Additive only.
--
-- `pipeline_project_links.image_build_json`: a Dockerfile import's implicit image workflow
-- (`{ branch, rootDir, dockerfile, image }`). The pipeline engine renders it next to the
-- repository's own `.yoal/workflows` files on push; null for an ordinary link.
ALTER TABLE pipeline_project_links ADD COLUMN image_build_json TEXT;

-- `registry_repositories.retention_json`: a per-repository retention override
-- (`{ keepTags?, keepDays?, rules? }`); null follows the registry's defaults.
ALTER TABLE registry_repositories ADD COLUMN retention_json TEXT;
