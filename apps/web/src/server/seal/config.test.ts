import { describe, expect, it } from 'vitest';
import {
  billingConfig,
  sealCreditsOffer,
  SEAL_CREDITS_UNAVAILABLE_MESSAGES,
  SEAL_PRICE_PLACEHOLDER_INR,
} from '../billing/config';

const SELLER = {
  INVOICE_SELLER_NAME: 'Codevibe Technology Private Limited',
  INVOICE_SELLER_GSTIN: '06AANCC6406C1ZX',
  INVOICE_SELLER_ADDRESS: 'SAS Tower, Gurugram, Haryana 122001',
};
const TEST_KEYS = { RAZORPAY_KEY_ID: 'rzp_test_abc123', RAZORPAY_KEY_SECRET: 'secret-value' };
const LIVE_KEYS = {
  RAZORPAY_KEY_ID: 'rzp_live_abc123',
  RAZORPAY_KEY_SECRET: 'secret-value',
  RAZORPAY_WEBHOOK_SECRET: 'webhook-secret',
  BILLING_LIVE: 'true',
};

describe('the price of a seal', () => {
  it('is a named placeholder while nothing is set and the install is not live', () => {
    const config = billingConfig({ ...SELLER, ...TEST_KEYS });
    expect(SEAL_PRICE_PLACEHOLDER_INR).toBe('10');
    expect(config.seal.pricePaise).toBe(1000);
    expect(config.seal.packs).toEqual([100, 500, 2000]);
    expect(config.seal.includedPlans).toEqual([]);
  });

  it('is never the placeholder on a live install: nothing is sold until a price is set', () => {
    const config = billingConfig({ ...SELLER, ...LIVE_KEYS, SEAL_SERVICE: 'true' });
    expect(config.seal.pricePaise).toBeNull();
    expect(config.problems.join(' ')).toContain('SEAL_PRICE_INR is not set');
    const offer = sealCreditsOffer(config, 'free');
    expect(offer.unavailable).toBe('price_not_set');
    expect(offer.pricePaise).toBeNull();
    expect(SEAL_CREDITS_UNAVAILABLE_MESSAGES.price_not_set).toBe(
      'Seal credits are not on sale on this server yet. Write to hello@codevibe.in to use the Codevibe seal.',
    );
    // Never a promise of a date.
    for (const message of Object.values(SEAL_CREDITS_UNAVAILABLE_MESSAGES)) {
      expect(message).not.toMatch(/soon/i);
    }
  });

  it('does not complain about the price on a live install that runs no seal service', () => {
    const config = billingConfig({ ...SELLER, ...LIVE_KEYS });
    expect(config.seal.pricePaise).toBeNull();
    expect(config.problems.join(' ')).not.toContain('SEAL_PRICE_INR');
  });

  it('is what the operator sets, with their packs', () => {
    const config = billingConfig({
      ...SELLER,
      ...LIVE_KEYS,
      SEAL_SERVICE: 'true',
      SEAL_PRICE_INR: '4.50',
      SEAL_CREDIT_PACKS: '1000, 250',
    });
    expect(config.seal.pricePaise).toBe(450);
    expect(config.seal.packs).toEqual([250, 1000]);
    expect(sealCreditsOffer(config, 'free')).toMatchObject({
      unavailable: null,
      pricePaise: 450,
      packs: [250, 1000],
      included: false,
    });
  });

  it('cannot be bought without a payment gateway', () => {
    const offer = sealCreditsOffer(billingConfig({ SEAL_PRICE_INR: '5' }), 'free');
    expect(offer.unavailable).toBe('payments_not_configured');
  });

  it('refuses a price of zero or a malformed one instead of selling at it', () => {
    for (const bad of ['0', '-3', 'ten']) {
      expect(() => billingConfig({ ...SELLER, ...TEST_KEYS, SEAL_PRICE_INR: bad })).toThrow(
        /SEAL_PRICE_INR/,
      );
    }
  });

  it('includes seals in the plans the operator names, and in no plan by default', () => {
    const config = billingConfig({ ...SELLER, ...TEST_KEYS, SEAL_INCLUDED_PLANS: 'unlimited' });
    expect(config.seal.includedPlans).toEqual(['unlimited']);
    expect(sealCreditsOffer(config, 'unlimited').included).toBe(true);
    expect(sealCreditsOffer(config, 'cloud').included).toBe(false);
    expect(() => billingConfig({ ...SELLER, ...TEST_KEYS, SEAL_INCLUDED_PLANS: 'gold' })).toThrow(
      /SEAL_INCLUDED_PLANS/,
    );
  });
});
