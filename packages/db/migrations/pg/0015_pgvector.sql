DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') THEN
    IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
      BEGIN
        EXECUTE 'CREATE EXTENSION IF NOT EXISTS vector';
      EXCEPTION
        WHEN insufficient_privilege OR undefined_file OR feature_not_supported THEN
          RETURN;
      END;
    ELSE
      RETURN;
    END IF;
  END IF;

  IF to_regtype('vector') IS NULL THEN
    RETURN;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = 'document_chunks'
       AND column_name = 'embedding_vec'
  ) THEN
    EXECUTE 'ALTER TABLE document_chunks ADD COLUMN embedding_vec vector(64)';
  END IF;

  EXECUTE $backfill$
    UPDATE document_chunks
       SET embedding_vec = embedding_json::text::vector
     WHERE embedding_vec IS NULL
       AND jsonb_typeof(embedding_json) = 'array'
       AND jsonb_array_length(embedding_json) = 64
       AND NOT EXISTS (
         SELECT 1
           FROM jsonb_array_elements(embedding_json) AS elem
          WHERE jsonb_typeof(elem) <> 'number'
       )
  $backfill$;

  EXECUTE 'CREATE INDEX IF NOT EXISTS document_chunks_embedding_hnsw ON document_chunks USING hnsw (embedding_vec vector_cosine_ops)';
END
$$;
