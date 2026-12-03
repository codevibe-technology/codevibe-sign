import { describe, expect, it } from 'vitest';
import { envProblems } from './env-check';

const good = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgres://sign:pw@db:5432/sign',
  APP_URL: 'https://sign.example.com',
  AUTH_SECRET: 'a'.repeat(40),
};

describe('envProblems', () => {
  it('accepts good settings', () => {
    expect(envProblems(good)).toEqual([]);
  });

  it('names values pasted with stray blanks or quotes, without the value', () => {
    const secret = 'GOCSPX-abcdefghijklmnop';
    const problems = envProblems({
      ...good,
      GOOGLE_CLIENT_SECRET: `${secret} `,
      GOOGLE_CLIENT_ID: `"${secret}"`,
      RAZORPAY_WEBHOOK_SECRET: ` ${secret}`,
    });
    expect(problems).toEqual([
      'GOOGLE_CLIENT_SECRET: ends with a space or other blank character',
      'GOOGLE_CLIENT_ID: is wrapped in quotes that became part of the value; set the raw value',
      'RAZORPAY_WEBHOOK_SECRET: starts with a space or other blank character',
    ]);
    expect(problems.join('\n')).not.toContain('abcdefghijklmnop');
  });

  it('keeps values that only contain quotes or spaces inside', () => {
    expect(envProblems({ ...good, MAIL_FROM: '"Your Company" <no-reply@example.com>' })).toEqual(
      [],
    );
    expect(envProblems({ ...good, SEAL_PASSPHRASE: "it's a long phrase" })).toEqual([]);
  });

  it('reports the app settings check by name', () => {
    const problems = envProblems({ ...good, AUTH_SECRET: 'short-secret-value' });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^AUTH_SECRET: /);
    expect(problems[0]).not.toContain('short-secret-value');
  });

  it('reports the billing settings check by name', () => {
    const problems = envProblems({
      ...good,
      RAZORPAY_KEY_ID: 'key_not_razorpay',
      RAZORPAY_KEY_SECRET: 'x'.repeat(20),
    });
    expect(problems).toEqual(['RAZORPAY_KEY_ID must look like rzp_test_... or rzp_live_...']);
  });

  it('ignores names that are not settings', () => {
    expect(envProblems({ ...good, npm_config_x: ' padded ' })).toEqual([]);
  });
});
