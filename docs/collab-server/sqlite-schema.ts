import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";

/**
 * The tables of each DocNode stored format. When the format changes, bump it:
 * the demo starts with empty tables and drops the old ones (see `sqlite-db.ts`).
 * Its documents are demos that expire anyway, so they are not migrated.
 */
export const TABLES = {
  documents: "documents_v2",
  operations: "operations_v2",
};

export const documents = sqliteTable(
  TABLES.documents,
  {
    docId: text("doc_id").notNull().primaryKey(),
    doc: text("doc").notNull(),
    clock: integer("clock").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [index(`${TABLES.documents}_updated_at_idx`).on(table.updatedAt)],
);

export const operations = sqliteTable(
  TABLES.operations,
  {
    docId: text("doc_id").notNull(),
    clock: integer("clock").notNull(),
    operations: text("operations").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.docId, table.clock] }),
    index(`${TABLES.operations}_doc_clock_idx`).on(table.docId, table.clock),
    index(`${TABLES.operations}_created_at_idx`).on(table.createdAt),
  ],
);
