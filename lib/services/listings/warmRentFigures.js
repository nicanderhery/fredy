/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Warm, cold and charges figures derived from what a listing already carries.
 *
 * The search-card `price` stays the figure the job's maxPrice filter and the notifications use.
 * These extra figures never replace it. They are filled at scrape time when the card (or an
 * earlier detail fetch) already said enough, so the background queue only opens a detail page
 * when the warm rent is still unknown.
 */

/** @typedef {'pending'|'done'|'failed'|'unsupported'} RentEnrichmentStatus */

/**
 * @typedef {Object} WarmRentFigures
 * @property {number|null} warmPrice
 * @property {number|null} coldPrice
 * @property {number|null} additionalCosts
 * @property {number|null} heatingCosts
 * @property {boolean|null} [chargesIncluded]
 * @property {number|null} [charges]
 */

const roundCents = (value) => Math.round(value * 100) / 100;

/**
 * A finite rent figure, or null.
 *
 * @param {*} value
 * @returns {number|null}
 */
export function asRentFigure(value) {
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) && number > 0 ? roundCents(number) : null;
}

/**
 * A finite cost figure, including a stated zero.
 *
 * @param {*} value
 * @returns {number|null}
 */
export function asCostFigure(value) {
  if (value == null || value === '') return null;
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) && number >= 0 ? roundCents(number) : null;
}

/**
 * Fill warm/cold/charges from a parsed listing or a stored row, without asking a portal.
 *
 * Providers may already set `warmPrice`, `coldPrice`, `additionalCosts` and `heatingCosts`. Where
 * they do not, the existing `chargesIncluded` / `charges` pair is enough:
 *
 * - a rent quoted with the charges in it is the warm rent
 * - a rent quoted without them is the cold rent, and the warm rent follows once the charges are known
 *
 * @param {Object} listing Parsed listing (camelCase) or stored row (snake_case).
 * @returns {WarmRentFigures}
 */
export function figuresFromListing(listing) {
  if (listing == null) {
    return { warmPrice: null, coldPrice: null, additionalCosts: null, heatingCosts: null };
  }

  const price = asRentFigure(listing.price);
  const included =
    listing.chargesIncluded ??
    (listing.charges_included == null ? null : listing.charges_included === 1 || listing.charges_included === true);
  const statedCharges = asCostFigure(listing.charges);
  const additionalCosts = asCostFigure(listing.additionalCosts ?? listing.additional_costs) ?? statedCharges;
  const heatingCosts = asCostFigure(listing.heatingCosts ?? listing.heating_costs);

  let warmPrice = asRentFigure(listing.warmPrice ?? listing.warm_price);
  let coldPrice = asRentFigure(listing.coldPrice ?? listing.cold_price);

  if (warmPrice == null && included === true && price != null) {
    warmPrice = price;
  }
  if (coldPrice == null && included === false && price != null) {
    coldPrice = price;
  }
  if (coldPrice == null && included == null && price != null && warmPrice == null) {
    // Unknown basis: the listed price is what the portal showed, usually the cold rent, but it is
    // not labelled as such. Leave cold empty until a detail page or a charges flag says so.
  }

  const chargesOnTop =
    additionalCosts != null || heatingCosts != null
      ? roundCents((additionalCosts ?? 0) + (heatingCosts ?? 0))
      : statedCharges;

  if (warmPrice == null && coldPrice != null && chargesOnTop != null && chargesOnTop > 0) {
    warmPrice = roundCents(coldPrice + chargesOnTop);
  }
  if (coldPrice == null && warmPrice != null && chargesOnTop != null && chargesOnTop > 0 && chargesOnTop < warmPrice) {
    coldPrice = roundCents(warmPrice - chargesOnTop);
  }
  if (warmPrice == null && coldPrice != null && statedCharges != null && statedCharges > 0) {
    warmPrice = roundCents(coldPrice + statedCharges);
  }

  return {
    warmPrice,
    coldPrice,
    additionalCosts: additionalCosts ?? (chargesOnTop != null && heatingCosts == null ? chargesOnTop : additionalCosts),
    heatingCosts,
    chargesIncluded: included ?? (warmPrice != null && coldPrice != null ? warmPrice === price && included : included),
    charges: statedCharges ?? (chargesOnTop != null && chargesOnTop > 0 ? chargesOnTop : null),
  };
}

/**
 * Whether the scrape already knows the warm rent, so no detail page is needed.
 *
 * @param {WarmRentFigures} figures
 * @returns {boolean}
 */
export function warmRentKnown(figures) {
  return figures?.warmPrice != null;
}

/**
 * Merge figures a detail page read onto what the row already had. A later null never wipes a
 * figure the scrape already stored.
 *
 * @param {WarmRentFigures} current
 * @param {Partial<WarmRentFigures>|null|undefined} next
 * @returns {WarmRentFigures}
 */
export function mergeFigures(current, next) {
  const merged = {
    warmPrice: asRentFigure(next?.warmPrice) ?? current.warmPrice,
    coldPrice: asRentFigure(next?.coldPrice) ?? current.coldPrice,
    additionalCosts: asCostFigure(next?.additionalCosts) ?? current.additionalCosts,
    heatingCosts: asCostFigure(next?.heatingCosts) ?? current.heatingCosts,
  };
  return figuresFromListing({
    price: merged.coldPrice ?? merged.warmPrice,
    warmPrice: merged.warmPrice,
    coldPrice: merged.coldPrice,
    additionalCosts: merged.additionalCosts,
    heatingCosts: merged.heatingCosts,
    chargesIncluded:
      merged.warmPrice != null && merged.coldPrice != null
        ? false
        : merged.warmPrice != null && merged.coldPrice == null
          ? true
          : null,
    charges:
      merged.additionalCosts != null || merged.heatingCosts != null
        ? roundCents((merged.additionalCosts ?? 0) + (merged.heatingCosts ?? 0))
        : null,
  });
}
