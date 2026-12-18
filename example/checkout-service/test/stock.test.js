import test from 'node:test'
import assert from 'node:assert/strict'
import { canReserve } from '../src/stock.js'

test('reserve remaining inventory exactly', () => assert.equal(canReserve(4, 4), true))
test('reject zero', () => assert.equal(canReserve(10, 0), false))
test('reject overbooking', () => assert.equal(canReserve(3, 4), false))
test('reserve part of inventory', () => assert.equal(canReserve(5, 3), true))
