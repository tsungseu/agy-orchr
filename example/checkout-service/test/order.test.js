import test from 'node:test'
import assert from 'node:assert/strict'
import { subtotal, shippingFee } from '../src/order.js'

test('sum units times quantities', () => {
  assert.equal(subtotal([{unit: 250, quantity: 3}, {unit: 120, quantity: 2}]), 990)
})
test('an empty cart is zero', () => assert.equal(subtotal([]), 0))
test('below threshold', () => assert.equal(shippingFee(4999), 600))
test('above threshold', () => assert.equal(shippingFee(5001), 0))
