export class DeliveryHeldError extends Error {
  constructor(connector: string) {
    super(`a ${connector} delivery with this key is held already`);
    this.name = 'DeliveryHeldError';
  }
}
