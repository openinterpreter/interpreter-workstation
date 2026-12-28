/** Validate the packaged product, including values merged from distribution overlays. */
export function verifyAccountFreeProduct(product) {
  const distribution = product.distribution;
  if (distribution?.auth?.provider !== 'none'
    || distribution.auth.url !== ''
    || distribution.auth.anonKey !== ''
    || distribution.hostedApiBaseUrl !== ''
    || distribution.billingApiBaseUrl !== '') {
    throw new Error('Expected disabled Interpreter authentication and empty auth, hosted and billing endpoints');
  }
  if (distribution.id === 'official' && distribution.newsletterUrl !== 'https://www.openinterpreter.com/v1/subscriptions') {
    throw new Error('Expected the fixed subscription endpoint for the official distribution');
  }
}
