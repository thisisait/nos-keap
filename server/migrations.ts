import Database from 'libsql';

interface Migration {
  id: string;
  sql: string;
}

const MIGRATIONS: Migration[] = [
  {
    id: '001-extension-foundation',
    sql: `
      CREATE TABLE IF NOT EXISTS extension_pairings (
        id TEXT PRIMARY KEY,
        user_code TEXT NOT NULL UNIQUE,
        device_secret_hash TEXT NOT NULL,
        client_name TEXT NOT NULL,
        requested_scopes TEXT NOT NULL,
        approved_scopes TEXT,
        user_id TEXT,
        username TEXT,
        name TEXT,
        email TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        expires_at INTEGER NOT NULL,
        approved_at INTEGER,
        created_at INTEGER DEFAULT (strftime('%s','now'))
      );
      CREATE INDEX IF NOT EXISTS extension_pairings_expires_idx ON extension_pairings(expires_at);

      CREATE TABLE IF NOT EXISTS extension_credentials (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        user_id TEXT NOT NULL,
        username TEXT NOT NULL,
        name TEXT,
        email TEXT,
        client_name TEXT NOT NULL,
        scopes TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        expires_at INTEGER NOT NULL,
        last_used_at INTEGER,
        revoked_at INTEGER,
        created_at INTEGER DEFAULT (strftime('%s','now'))
      );
      CREATE INDEX IF NOT EXISTS extension_credentials_user_idx ON extension_credentials(user_id, status);

      CREATE TABLE IF NOT EXISTS extension_drafts (
        id TEXT PRIMARY KEY,
        credential_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER,
        created_at INTEGER DEFAULT (strftime('%s','now')),
        updated_at INTEGER DEFAULT (strftime('%s','now'))
      );
      CREATE INDEX IF NOT EXISTS extension_drafts_owner_idx ON extension_drafts(owner_id, expires_at);

      -- UNUSED as of v1.27.0 — dead schema, deliberately retained.
      --
      -- Created by this migration since 001 and touched by ZERO lines of code:
      -- no reader, no writer, no accessor, no test. It has never held a row in
      -- any environment. The only live type surface is db.objectTypes()
      -- ("SELECT DISTINCT type FROM knowledge_objects"), which is an *observed*
      -- enum derived from instances — not a registry, and not backed by this.
      --
      -- SUPERSEDED 2026-07-26 — this table is now slated for DROP, and nothing
      -- should be built on it.
      --
      -- It was kept as the named destination for one piece of pending work: a
      -- type registry that would turn nos-cortex-lang's "ent:" operand from
      -- refused into resolvable (cortex-validate.md §1.4 refuses "ent:" outright
      -- *because* this table is empty — validating against an empty registry
      -- yields a route that appears to typecheck entity references while
      -- rejecting every one of them).
      --
      -- That registry turned out to exist already, under another name.
      -- data_tables carries id / user_id / schema_json / driver / visibility
      -- with table_rows for instances and table_row_history for lineage:
      -- user-defined schema, per-user ownership, a storage-driver abstraction,
      -- live rows and a live consumer. "ent:" resolves against THAT.
      -- See nOS docs/plans/cortex-self-core.md §6b.
      --
      -- The drop rides the same change that lands "ent:" resolution; doing it
      -- earlier would be a migration for a table nobody reads.
      -- See docs/specs/cortex-validate.md §1.4.
      CREATE TABLE IF NOT EXISTS object_type_definitions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        schema_json TEXT NOT NULL DEFAULT '{}',
        ui_json TEXT NOT NULL DEFAULT '{}',
        connector_key TEXT,
        target_ref TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'active',
        created_at INTEGER DEFAULT (strftime('%s','now')),
        updated_at INTEGER DEFAULT (strftime('%s','now'))
      );
      CREATE INDEX IF NOT EXISTS object_type_definitions_user_idx ON object_type_definitions(user_id, status);

      CREATE TABLE IF NOT EXISTS extension_audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        credential_id TEXT,
        user_id TEXT,
        action TEXT NOT NULL,
        resource_kind TEXT,
        resource_id TEXT,
        detail TEXT,
        created_at INTEGER DEFAULT (strftime('%s','now'))
      );
      CREATE INDEX IF NOT EXISTS extension_audit_user_idx ON extension_audit_events(user_id, created_at);
    `,
  },
  {
    // Data tables (Track R2′): registry + rows + append-only history for the
    // libsql driver. Rows are one JSON blob per row — the schema lives in the
    // registry (shared/contracts/table.ts), aggregation reads via
    // json_extract. Other drivers (rustfs/postgres/grist) keep their data
    // elsewhere and only register here.
    id: '002-data-tables',
    sql: `
      CREATE TABLE IF NOT EXISTS data_tables (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT,
        driver TEXT NOT NULL DEFAULT 'libsql',
        schema_json TEXT NOT NULL,
        visibility TEXT NOT NULL DEFAULT 'private',
        row_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER DEFAULT (strftime('%s','now')),
        updated_at INTEGER DEFAULT (strftime('%s','now'))
      );
      CREATE INDEX IF NOT EXISTS data_tables_user_idx ON data_tables(user_id);

      CREATE TABLE IF NOT EXISTS table_rows (
        table_id TEXT NOT NULL,
        row_id TEXT NOT NULL,
        data TEXT NOT NULL,
        created_at INTEGER DEFAULT (strftime('%s','now')),
        updated_at INTEGER DEFAULT (strftime('%s','now')),
        updated_by TEXT NOT NULL,
        PRIMARY KEY (table_id, row_id)
      );

      CREATE TABLE IF NOT EXISTS table_row_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        table_id TEXT NOT NULL,
        row_id TEXT NOT NULL,
        op TEXT NOT NULL,
        data TEXT,
        actor TEXT NOT NULL,
        at INTEGER DEFAULT (strftime('%s','now'))
      );
      CREATE INDEX IF NOT EXISTS table_row_history_idx ON table_row_history(table_id, row_id, at);
    `,
  },
  {
    // The K1/brief dup-guards read open proposals through listPromotions'
    // default LIMIT 200 — beyond 200 open rows the guard went blind and
    // re-proposals landed as duplicate rows instead of superseding. The
    // guards now read uncapped (db.openPromotions); this clears the rows
    // the blind window let in, keeping the newest proposal per node.
    id: '003-dedupe-open-desc-brief-promotions',
    sql: `
      DELETE FROM promotions WHERE status = 'proposed' AND kind IN ('desc','brief') AND id NOT IN (
        SELECT id FROM (
          SELECT id, ROW_NUMBER() OVER (
            PARTITION BY kind, json_extract(object_json, '$.nodeId')
            ORDER BY created_at DESC, id DESC
          ) AS rn
          FROM promotions WHERE status = 'proposed' AND kind IN ('desc','brief')
        ) WHERE rn = 1
      );
    `,
  },
  {
    // Mapped folders (admin-managed read-only mirrors): each row maps a
    // directory inside a KEAP_FS_ROOTS mount onto a mirrored object set in
    // knowledge_objects (owner 'fsmap:<id>', object ids 'fsm:…'). CRUD lives
    // in server/db.ts, the walk in server/fs-sync.ts, the roots registry in
    // server/fs-roots.ts.
    id: '004-fs-mappings',
    sql: `
      CREATE TABLE IF NOT EXISTS fs_mappings (
        id               TEXT PRIMARY KEY,              -- 'm-'+8 hex, server-minted, immutable
        root_key         TEXT NOT NULL,                 -- key into KEAP_FS_ROOTS
        rel_path         TEXT NOT NULL DEFAULT '',      -- '/'-separated inside the root; '' = whole root
        label            TEXT NOT NULL,                 -- popisek; constellation hub name
        description      TEXT,
        nest_under_files INTEGER NOT NULL DEFAULT 1,    -- 1 = under central Files core, 0 = standalone
        schema_json      TEXT NOT NULL DEFAULT '{}',    -- {"type"?:string,"frontmatter"?:object}
        tags             TEXT NOT NULL DEFAULT '[]',    -- JSON string[]
        taxonomy_root    TEXT,                          -- primary anchor node id
        taxonomy_links   TEXT NOT NULL DEFAULT '[]',    -- JSON string[] of extra node ids
        visibility       TEXT NOT NULL DEFAULT 'shared',-- 'shared'|'private', copied to objects
        enabled          INTEGER NOT NULL DEFAULT 1,    -- 0 = paused: no sync, objects retained
        created_by       TEXT NOT NULL,                 -- admin uid (audit)
        last_sync_at     INTEGER,
        last_sync_json   TEXT,                          -- last FsMappingSyncResult (status survives restarts)
        created_at       INTEGER DEFAULT (strftime('%s','now')),
        updated_at       INTEGER DEFAULT (strftime('%s','now'))
      );
      CREATE UNIQUE INDEX IF NOT EXISTS fs_mappings_root_path_idx ON fs_mappings(root_key, rel_path);
      -- knowledge_objects has NO user_id index before this migration; the
      -- owner-scoped count/delete/sync-index queries (db.ts) need it.
      CREATE INDEX IF NOT EXISTS knowledge_objects_user_idx ON knowledge_objects(user_id);
    `,
  },
  {
    // Topics mode: server-side spherical k-means over stored kind='object'
    // vectors with sticky identities. Centroids are plain JSON text on
    // purpose (decision #16) — this migration runs before/independently of the
    // libSQL vector layer (db.ts VECTOR_SCHEMA try/catch), so persisted topics
    // stay readable and render frozen even when vectorsOk=false. The clustering
    // pipeline lives in server/topics.ts + server/topics-math.ts; readers/
    // writers in server/db.ts. A topic id, once minted, never changes meaning,
    // position, or membership without a measured cause (warm-start identity,
    // assignment hysteresis, birth-frozen θ).
    id: '005-topic-clusters',
    sql: `
      CREATE TABLE IF NOT EXISTS topic_clusters (
        id            TEXT PRIMARY KEY,             -- 't-'+8 hex, server-minted, IMMUTABLE (keys client geometry)
        label         TEXT NOT NULL,
        label_auto    TEXT NOT NULL,
        label_locked  INTEGER NOT NULL DEFAULT 0,   -- 1 = admin-renamed; auto never overwrites
        terms_json    TEXT NOT NULL DEFAULT '[]',   -- JSON string[] top-8 c-TF-IDF terms (panel chips)
        churn_accum   REAL NOT NULL DEFAULT 0,      -- cumulative membership churn since last label promotion
        centroid_json TEXT NOT NULL,                -- JSON number[768], unit-normalized (warm-start seed)
        theta         REAL NOT NULL,                -- ring angle, frozen at birth; changes ONLY via admin reanchor/reset
        model         TEXT NOT NULL,                -- embedding model of the vector space
        member_count  INTEGER NOT NULL DEFAULT 0,   -- corpus-global (server bookkeeping; payload counts are per-viewer)
        empty_runs    INTEGER NOT NULL DEFAULT 0,
        created_at    INTEGER DEFAULT (strftime('%s','now')),
        updated_at    INTEGER DEFAULT (strftime('%s','now'))
      );
      CREATE TABLE IF NOT EXISTS topic_assignments (
        object_id  TEXT PRIMARY KEY,                -- knowledge_objects.id == embeddings.ref_id (kind='object')
        topic_id   TEXT NOT NULL,
        distance   REAL NOT NULL,                   -- cosine distance at assignment time
        updated_at INTEGER DEFAULT (strftime('%s','now'))
      );
      CREATE INDEX IF NOT EXISTS topic_assignments_topic_idx ON topic_assignments(topic_id);
      CREATE TABLE IF NOT EXISTS topic_runs (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        ran_at      INTEGER DEFAULT (strftime('%s','now')),
        model       TEXT NOT NULL,
        k           INTEGER NOT NULL,
        n           INTEGER NOT NULL,
        moved       INTEGER NOT NULL,
        params_json TEXT NOT NULL                   -- {tau, kTarget, reset?, born, retired, ms}
      );
    `,
  },
  {
    // Track R3 stage 1 — the typed cross-type relation store. `concept_relations`
    // (server/db.ts SCHEMA + knowledge/ingest.mjs) STAYS the ToE ingest target,
    // shape-frozen, so ingest's ON CONFLICT(from_id,to_id,type) and per-domain
    // prefix resets keep working untouched. This migration adds a GENERALIZED
    // store beside it: `relations` carries node↔object edges with provenance +
    // a moderation status, and `relation_types` is the growable controlled
    // vocabulary. The ToE set is MIRRORED into `relations` at boot
    // (db.syncToeRelations) as source='toe', status='confirmed' — a live mirror,
    // not a one-time copy, so a re-ingest (which rewrites concept_relations) is
    // reflected on the next start. Derived edges (source='derived') live ONLY
    // here, so ingest.mjs's reset never touches them. Pure DDL only — the seed
    // (relation_types) and the mirror (relations) are idempotent boot steps.
    id: '006-typed-relations',
    sql: `
      CREATE TABLE IF NOT EXISTS relations (
        id            TEXT PRIMARY KEY,             -- deterministic: hash(from_ref|to_ref|type)
        from_ref      TEXT NOT NULL,                -- taxonomy node id | knowledge_objects.id
        to_ref        TEXT NOT NULL,
        from_kind     TEXT NOT NULL DEFAULT 'node', -- 'node' | 'object'
        to_kind       TEXT NOT NULL DEFAULT 'node',
        type          TEXT NOT NULL,                -- relation_types.type
        confidence    REAL,                         -- 0..1 (ToE: mapped from the explored rating)
        justification TEXT,                         -- moderation rationale (derived) — the Sonnet reason
        source        TEXT NOT NULL DEFAULT 'derived', -- 'toe' | 'derived' | 'manual'
        status        TEXT NOT NULL DEFAULT 'proposed', -- 'proposed' | 'confirmed' | 'rejected'
        model         TEXT,                         -- classifier model that typed a derived edge
        created_at    INTEGER,
        UNIQUE (from_ref, to_ref, type)             -- idempotency key for upserts + dedupe
      );
      CREATE INDEX IF NOT EXISTS relations_status_idx ON relations(status);
      CREATE INDEX IF NOT EXISTS relations_from_idx   ON relations(from_ref, from_kind);
      CREATE INDEX IF NOT EXISTS relations_to_idx     ON relations(to_ref, to_kind);

      CREATE TABLE IF NOT EXISTS relation_types (
        type        TEXT PRIMARY KEY,
        label       TEXT NOT NULL,                  -- verb shown on the edge (stage-2 render)
        color       TEXT,                           -- edge hue (stage-2 render)
        description TEXT,
        status      TEXT NOT NULL DEFAULT 'seed',   -- 'seed' | 'proposed' | 'confirmed'
        created_at  INTEGER
      );
    `,
  },
  {
    // The back-reference index for `rowRef` (shared/contracts/table.ts).
    //
    // "Which rows point AT this one" is the query behind three separate
    // features: the UI back-reference panel, `onDelete: 'restrict'`, and the
    // graph's row->row edge enumeration. Against `table_rows` alone it is a full
    // scan, because rows are keyed (table_id, row_id) with the cells inside a
    // JSON blob.
    //
    // A narrow MIRROR is used instead of indexing the blob. The alternative —
    // an expression index per (table, rowRef column), e.g.
    //   CREATE INDEX .. ON table_rows(json_extract(data,'$.customer'))
    //                     WHERE table_id='invoice'
    // — needs runtime DDL every time a user adds a column (and DDL cannot be
    // parameterised, so index naming would lean entirely on the slug regex),
    // grows one index per reference, and is only used by the planner when the
    // query repeats the expression byte-for-byte. The mirror needs no DDL after
    // this migration, answers every table through ONE index, and — because it
    // lives here rather than beside the rows — serves drivers whose rows are not
    // in SQL at all (rustfs).
    //
    // Its one real risk is drift from `data`. Mitigated by a single write path
    // inside the row's own transaction (server/tables.ts) plus rebuildRowRefs()
    // and a test that mutates rows and asserts the mirror still matches.
    //
    // Deliberately NOT a foreign key: the target may live in another driver, and
    // a hard FK would make a cross-driver reference unwritable rather than
    // merely unenforced.
    id: '007-row-refs',
    sql: `
      CREATE TABLE IF NOT EXISTS table_row_refs (
        from_table TEXT NOT NULL,
        from_row   TEXT NOT NULL,
        column_key TEXT NOT NULL,
        to_table   TEXT NOT NULL,
        to_row     TEXT NOT NULL,
        PRIMARY KEY (from_table, from_row, column_key)
      );
      -- The whole point: "who points at me". The PK already covers the
      -- from-side, so no second index is created for it.
      CREATE INDEX IF NOT EXISTS table_row_refs_to_idx
        ON table_row_refs(to_table, to_row);
    `,
  },
  {
    // R4 stage 1 (docs/specs/conditional-relations.md "Suggested staging" #1):
    // the vocabulary splits in two — entity verbs relate knowledge items,
    // meta verbs (a future 'conditioned-on') relate STATEMENTS. Mixing them in
    // one flat registry would offer the R3 classifier a meta-verb for an
    // entity pair it can never apply correctly, so the split lands before any
    // meta verb exists. Every current verb relates entities — hence the
    // default; the candidates endpoint filters on it.
    id: '008-relation-scope',
    sql: `
      ALTER TABLE relation_types ADD COLUMN scope TEXT NOT NULL DEFAULT 'entity';
    `,
  },
  {
    // dtt-share-model enforcement: the explicit ACL beside the tier grade
    // (data_tables.shared_with, JSON ShareEntry[]) and the per-row sharing
    // triple (table_rows.sharing, JSON RowSharing — owner stamped at insert,
    // NULL = row governed entirely by its table). Contract:
    // shared/contracts/visibility.ts.
    id: '009-sharing',
    sql: `
      ALTER TABLE data_tables ADD COLUMN shared_with TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE table_rows ADD COLUMN sharing TEXT;
    `,
  },
  {
    // Todos stop being a separate entity: each user's todos become rows in
    // their own PRIVATE DataTable 'todos-<uid>' (table privacy is the
    // isolation — no per-row sharing needed; the write law is why it is
    // per-user: new rows in a communal table would need write grants for
    // every user). The runtime table is ensured by GET /api/todos-table;
    // this migration only carries existing data across, then drops the old
    // entity. The CREATE IF NOT EXISTS guard makes it a no-op on a fresh DB
    // (the app schema no longer creates todos).
    id: '010-todos-to-dtt',
    sql: `
      CREATE TABLE IF NOT EXISTS todos (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL DEFAULT 'local',
        title TEXT NOT NULL,
        completed INTEGER DEFAULT 0,
        created_at INTEGER DEFAULT (strftime('%s','now')),
        updated_at INTEGER DEFAULT (strftime('%s','now'))
      );
      INSERT OR IGNORE INTO data_tables (id, user_id, title, driver, schema_json, visibility, row_count)
      SELECT 'todos-' || user_id, user_id, 'Todos', 'libsql',
             '{"columns":[{"key":"title","label":"Title","kind":"text","role":"dimension","required":true},{"key":"completed","label":"Done","kind":"boolean","role":"attribute"}]}',
             'private', COUNT(*)
        FROM todos GROUP BY user_id;
      INSERT OR IGNORE INTO table_rows (table_id, row_id, data, created_at, updated_at, updated_by)
      SELECT 'todos-' || user_id, id,
             json_object('title', title, 'completed', json(CASE WHEN completed THEN 'true' ELSE 'false' END)),
             created_at, updated_at, user_id
        FROM todos;
      DROP TABLE todos;
    `,
  },
  {
    // Who last changed a table's ACL through the agent door's sharing route
    // (operator 2026-10-11: the route must say which agent changed sharing).
    id: '011-sharing-changed-by',
    sql: `
      ALTER TABLE data_tables ADD COLUMN sharing_changed_by TEXT;
      ALTER TABLE data_tables ADD COLUMN sharing_changed_at INTEGER;
    `,
  },
];

export function runMigrations(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    id TEXT PRIMARY KEY,
    applied_at INTEGER DEFAULT (strftime('%s','now'))
  )`);
  const applied = new Set(
    (db.prepare('SELECT id FROM schema_migrations').all() as Array<{ id: string }>).map((row) => row.id),
  );
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.id)) continue;
    const apply = db.transaction(() => {
      db.exec(migration.sql);
      db.prepare('INSERT INTO schema_migrations (id) VALUES (?)').run(migration.id);
    });
    apply();
  }
}
