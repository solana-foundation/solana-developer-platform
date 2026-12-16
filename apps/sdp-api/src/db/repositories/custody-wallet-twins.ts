/**
 * The custody wallets of a project at the same address as the one bound to `?`, itself included:
 * two connections to one key are two custody wallets at one address. A movement into that
 * address is recorded once per project (0306), through whichever of them synced it, so a
 * wallet's filter finds its recorded movements through any of them.
 */
export const TWIN_CUSTODY_WALLETS_SQL = `SELECT twin.id FROM custody_wallets twin
  JOIN custody_wallets me ON me.organization_id = twin.organization_id
   AND me.project_id = twin.project_id AND me.public_key = twin.public_key
 WHERE me.id = ?`;
