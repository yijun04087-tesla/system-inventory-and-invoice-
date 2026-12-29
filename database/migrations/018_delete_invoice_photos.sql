-- The photos and files of a supplier invoice are deleted when it is approved. The row stays without its
-- content, so the same file uploaded again is still recognised by its fingerprint (sha256).
-- Nothing that is already stored is deleted here.
ALTER TABLE documents ALTER COLUMN data DROP NOT NULL;
