/**
 * The tenant a single-tenant app writes: one fixed text id, so a store is
 * always scoped to a tenant and a second tenant needs no migration. The same
 * word the job engine uses, so an app running both has one system tenant.
 */
export const SYSTEM_TENANT = "__system__";
