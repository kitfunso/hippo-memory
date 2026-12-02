export const company = {
  name: 'KITFUNSO LTD',
  number: '17016888',
  registeredIn: 'England and Wales',
  registeredOffice: '',
  email: 'keith@kitfunso.com',
  updated: '2 December 2026',
  teamTerms: 'https://buy.hippo-memory.com/terms',
  paddleBuyerTerms: 'https://www.paddle.com/legal/checkout-buyer-terms',
  paddleRefunds: 'https://www.paddle.com/legal/refund-policy',
  paddlePrivacy: 'https://www.paddle.com/legal/privacy',
  paddleOrders: 'https://paddle.net',
  ico: 'https://ico.org.uk/make-a-complaint/',
  refundDays: 30,
} as const;

export function registeredOffice(): string {
  if (company.registeredOffice.trim() === '') {
    throw new Error(
      'company.registeredOffice is empty in website/src/content/legal.ts. UK law and Paddle need the registered office on the legal pages: set it before you build them.',
    );
  }
  return company.registeredOffice;
}
