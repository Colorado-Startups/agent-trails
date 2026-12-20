import {
  cleanPlanId,
  parseInventory,
  parseMine,
  parsePerks,
  parsePerkules,
  parsePylonLogins,
  parsePylonPlans,
} from '../adapters/public.ts';
import type { Catalog, Item, Listing } from './types.ts';

export type CatalogInputs = {
  pylonPlans?: unknown;
  pylonLogins?: unknown;
  perks?: unknown;
  perkules?: unknown;
  mine?: unknown;
  inventory?: unknown;
  manualPlanIds?: readonly unknown[];
};

export type CatalogSection = {
  source: 'pylon plans' | 'pylon logins' | 'perks' | 'perkules';
  items: Item[];
};

export type DetailedCatalog = {
  catalog: Catalog;
  sections: CatalogSection[];
};

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

export function assembleCatalogDetailed(inputs: CatalogInputs): DetailedCatalog {
  const sections: CatalogSection[] = [];
  if (inputs.pylonPlans !== undefined) {
    sections.push({ source: 'pylon plans', items: parsePylonPlans(inputs.pylonPlans) });
  }
  if (inputs.pylonLogins !== undefined) {
    sections.push({ source: 'pylon logins', items: parsePylonLogins(inputs.pylonLogins) });
  }
  if (inputs.perks !== undefined) {
    sections.push({ source: 'perks', items: parsePerks(inputs.perks) });
  }
  if (inputs.perkules !== undefined) {
    sections.push({ source: 'perkules', items: parsePerkules(inputs.perkules) });
  }

  const mineIds = inputs.mine === undefined ? [] : parseMine(inputs.mine);
  const manualIds = (inputs.manualPlanIds ?? []).map((id) => cleanPlanId(id));
  const listings: Listing[] = inputs.inventory === undefined ? [] : parseInventory(inputs.inventory);

  return {
    catalog: {
      items: sections.flatMap((section) => section.items),
      selectedPlanIds: sortedUnique([...mineIds, ...manualIds]),
      listings,
    },
    sections,
  };
}

export function assembleCatalog(inputs: CatalogInputs): Catalog {
  return assembleCatalogDetailed(inputs).catalog;
}
