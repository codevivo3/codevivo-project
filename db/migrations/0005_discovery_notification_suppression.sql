ALTER TABLE discovery.notification_outbox
  ADD COLUMN suppressed_at timestamptz,
  ADD COLUMN suppression_reason text,
  ADD COLUMN suppressed_by_role text;

ALTER TABLE discovery.notification_outbox
  DROP CONSTRAINT notification_status_valid,
  ADD CONSTRAINT notification_status_valid CHECK (
    delivery_status IN ('pending', 'processing', 'sent', 'failed', 'suppressed')
  ),
  ADD CONSTRAINT notification_suppression_state_valid CHECK (
    (
      delivery_status = 'suppressed'
      AND suppressed_at IS NOT NULL
      AND suppression_reason IS NOT NULL
      AND length(btrim(suppression_reason)) BETWEEN 1 AND 500
      AND suppressed_by_role IS NOT NULL
      AND suppressed_by_role = 'codevivo_discovery_admin'
      AND attempt_count = 0
      AND next_attempt_at IS NULL
      AND last_attempt_at IS NULL
      AND delivered_at IS NULL
      AND last_error IS NULL
      AND provider_message_id IS NULL
    )
    OR
    (
      delivery_status <> 'suppressed'
      AND suppressed_at IS NULL
      AND suppression_reason IS NULL
      AND suppressed_by_role IS NULL
    )
  );

CREATE FUNCTION discovery.suppress_notification_event(
  p_submission_reference text,
  p_reason text
)
RETURNS TABLE (
  outcome text,
  submission_reference text,
  suppressed_at timestamptz,
  suppressed_by_role text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_candidate record;
  v_event_count integer := 0;
BEGIN
  IF session_user <> 'codevivo_discovery_admin' THEN
    RAISE EXCEPTION 'notification suppression requires the administration role'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF
    p_submission_reference IS NULL
    OR p_submission_reference !~ '^CV-[0-9]{4}-[A-F0-9]{12}$'
    OR p_reason IS NULL
    OR length(btrim(p_reason)) NOT BETWEEN 1 AND 500
  THEN
    RAISE EXCEPTION 'invalid notification suppression arguments'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  FOR v_candidate IN
    SELECT
      outbox.id,
      outbox.delivery_status,
      outbox.attempt_count,
      outbox.next_attempt_at,
      outbox.last_attempt_at,
      outbox.delivered_at,
      outbox.last_error,
      outbox.provider_message_id,
      outbox.suppressed_at,
      outbox.suppressed_by_role
    FROM discovery.notification_outbox AS outbox
    INNER JOIN discovery.project_briefs AS briefs
      ON briefs.id = outbox.brief_id
    WHERE briefs.submission_reference = p_submission_reference
      AND briefs.state = 'submitted'
      AND outbox.event_type = 'project_brief_submitted'
    ORDER BY outbox.id
    FOR UPDATE OF outbox
  LOOP
    v_event_count := v_event_count + 1;
  END LOOP;

  IF v_event_count = 0 THEN
    RAISE EXCEPTION 'notification event not found'
      USING ERRCODE = 'no_data_found';
  END IF;

  IF v_event_count <> 1 THEN
    RAISE EXCEPTION 'ambiguous notification event'
      USING ERRCODE = 'cardinality_violation';
  END IF;

  IF v_candidate.delivery_status = 'suppressed' THEN
    RETURN QUERY SELECT
      'already_suppressed'::text,
      p_submission_reference,
      v_candidate.suppressed_at,
      v_candidate.suppressed_by_role;
    RETURN;
  END IF;

  IF
    v_candidate.delivery_status <> 'pending'
    OR v_candidate.attempt_count <> 0
    OR v_candidate.next_attempt_at IS NOT NULL
    OR v_candidate.last_attempt_at IS NOT NULL
    OR v_candidate.delivered_at IS NOT NULL
    OR v_candidate.last_error IS NOT NULL
    OR v_candidate.provider_message_id IS NOT NULL
  THEN
    RAISE EXCEPTION 'notification event is not eligible for suppression'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;

  RETURN QUERY
  UPDATE discovery.notification_outbox AS outbox
  SET
    delivery_status = 'suppressed',
    suppressed_at = statement_timestamp(),
    suppression_reason = btrim(p_reason),
    suppressed_by_role = session_user::text
  WHERE outbox.id = v_candidate.id
    AND outbox.delivery_status = 'pending'
    AND outbox.attempt_count = 0
  RETURNING
    'suppressed'::text,
    p_submission_reference,
    outbox.suppressed_at,
    outbox.suppressed_by_role;
END
$function$;

ALTER FUNCTION discovery.suppress_notification_event(text, text)
  OWNER TO codevivo_discovery_migration;

REVOKE ALL ON FUNCTION discovery.suppress_notification_event(text, text)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION discovery.suppress_notification_event(text, text)
  FROM codevivo_discovery_runtime;
GRANT EXECUTE ON FUNCTION discovery.suppress_notification_event(text, text)
  TO codevivo_discovery_admin;
GRANT ALL PRIVILEGES ON FUNCTION discovery.suppress_notification_event(text, text)
  TO codevivo_discovery_migration;

REVOKE DELETE ON discovery.notification_outbox
  FROM codevivo_discovery_admin;
REVOKE UPDATE (
  delivery_status,
  attempt_count,
  next_attempt_at,
  last_attempt_at,
  delivered_at,
  last_error
) ON discovery.notification_outbox FROM codevivo_discovery_admin;
