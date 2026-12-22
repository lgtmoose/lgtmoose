import type pg from "pg";

export interface Person {
  readonly id: string;
  readonly email: string;
  readonly name: string | undefined;
}

/** An email as the person list keeps it: trimmed, in lower case. Undefined when it isn't one. */
export function normalEmail(email: string): string | undefined {
  const normal = email.trim().toLowerCase();
  const at = normal.indexOf("@");
  if (at <= 0 || at !== normal.lastIndexOf("@") || at === normal.length - 1) return undefined;
  if (/\s/.test(normal)) return undefined;
  return normal;
}

/** A uuid in its usual form, in either case: the only ids the list has. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Row {
  id: string;
  email: string;
  name: string | null;
}

const person = (row: Row): Person => ({
  id: row.id,
  email: row.email,
  name: row.name ?? undefined,
});

/**
 * The coworker's person list on Postgres (NIC-1504). `personByEmail` is the identity check's port:
 * an asker is a person only when their confirmed email is on this list. An admin adds and removes
 * people; nothing a chat platform sends changes it.
 *
 * Removing a person also deletes their sign-ins to custom sources (`coworker_source_grants`
 * cascades). Not covered here: anything else NIC-1504's leavers delete, and who may call `add`
 * and `remove` (`/coworker people`, for admins, NIC-2056).
 */
export function createPersonStore(pool: pg.Pool) {
  return {
    /** The person with this email, compared trimmed and in lower case, or undefined. */
    async personByEmail(email: string): Promise<string | undefined> {
      const normal = normalEmail(email);
      if (normal === undefined) return undefined;
      const result = await pool.query<{ id: string }>(
        "select id from coworker_people where email = $1",
        [normal],
      );
      return result.rows[0]?.id;
    },

    /**
     * Adds a person, or renames the one with this email when a name is given (a missing or blank
     * name keeps theirs), and returns them. Throws a RangeError for something that isn't an email.
     */
    async add(input: { readonly email: string; readonly name?: string }): Promise<Person> {
      const email = normalEmail(input.email);
      if (email === undefined) throw new RangeError("Not an email address");
      const name = input.name?.trim() || null;
      const result = await pool.query<Row>(
        `insert into coworker_people (email, name) values ($1, $2)
         on conflict (email) do update set name = coalesce(excluded.name, coworker_people.name)
         returning id, email, name`,
        [email, name],
      );
      const row = result.rows[0];
      if (row === undefined) throw new Error("The person wasn't recorded");
      return person(row);
    },

    /** Removes a person. True when they were on the list. */
    async remove(id: string): Promise<boolean> {
      if (!UUID.test(id)) return false;
      const result = await pool.query("delete from coworker_people where id = $1::uuid", [id]);
      return result.rowCount === 1;
    },

    /** Everyone on the list, by email. */
    async list(): Promise<Person[]> {
      const result = await pool.query<Row>(
        "select id, email, name from coworker_people order by email",
      );
      return result.rows.map(person);
    },
  };
}

export type PersonStore = ReturnType<typeof createPersonStore>;
