ALTER TABLE contact.contacts
  ADD COLUMN first_name text,
  ADD COLUMN last_name text,
  ADD CONSTRAINT contacts_structured_name_valid CHECK (
    (first_name IS NULL AND last_name IS NULL)
    OR (
      first_name IS NOT NULL AND last_name IS NOT NULL
      AND length(first_name) > 0 AND length(last_name) > 0
      AND first_name = btrim(first_name) AND last_name = btrim(last_name)
      AND first_name !~ E'[\\r\\n]' AND last_name !~ E'[\\r\\n]'
      AND display_name = first_name || ' ' || last_name
    )
  );

ALTER TABLE contact.inquiries
  ADD COLUMN submitted_first_name text,
  ADD COLUMN submitted_last_name text,
  ADD CONSTRAINT inquiries_structured_name_valid CHECK (
    (submitted_first_name IS NULL AND submitted_last_name IS NULL)
    OR (
      submitted_first_name IS NOT NULL AND submitted_last_name IS NOT NULL
      AND length(submitted_first_name) > 0 AND length(submitted_last_name) > 0
      AND submitted_first_name = btrim(submitted_first_name)
      AND submitted_last_name = btrim(submitted_last_name)
      AND submitted_first_name !~ E'[\\r\\n]' AND submitted_last_name !~ E'[\\r\\n]'
      AND submitted_name = submitted_first_name || ' ' || submitted_last_name
    )
  );

-- An older writer can still update display_name without sending name parts.
-- Clear stale parts on the contact profile and preserve every inquiry snapshot.
CREATE FUNCTION contact.clear_stale_contact_name_parts() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $function$
BEGIN
  IF NEW.display_name IS DISTINCT FROM OLD.display_name
    AND NEW.first_name IS NOT DISTINCT FROM OLD.first_name
    AND NEW.last_name IS NOT DISTINCT FROM OLD.last_name
  THEN
    NEW.first_name := NULL;
    NEW.last_name := NULL;
  END IF;
  RETURN NEW;
END;
$function$;

CREATE TRIGGER contacts_clear_stale_name_parts
BEFORE UPDATE OF display_name ON contact.contacts
FOR EACH ROW EXECUTE FUNCTION contact.clear_stale_contact_name_parts();

REVOKE ALL ON FUNCTION contact.clear_stale_contact_name_parts() FROM PUBLIC;
GRANT UPDATE (first_name, last_name) ON contact.contacts
  TO codevivo_contact_runtime;
