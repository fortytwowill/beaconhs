import assert from 'node:assert/strict'
import test from 'node:test'
import { createRowRenderer, renderTemplate } from './transform'

test('renders placeholders and chained operations as before', () => {
  const row = { a: ' x ', b: { c: 'y' } }
  assert.equal(renderTemplate('{{ a | trim | upper }}-{{b.c|suffix:!}}', row), 'X-y!')
  assert.equal(renderTemplate('{{a}{{ b.c }} {{}} {{  }}| {{open', row), '{{a}y {{}} | {{open')
  assert.equal(renderTemplate('{{{b.c}} {{x|default:{}}', row), ' {')
})

test('rejects values that chained replacements would blow up', () => {
  const template = `{{x|default:a${'|replace:a:aaaaaaaaaa'.repeat(12)}}}`
  assert.throws(() => renderTemplate(template, {}), /output is longer/)
})

test('rejects long operation chains, repeated expansion and oversized templates', () => {
  assert.throws(() => renderTemplate(`{{x${'|trim'.repeat(21)}}}`, {}), /operations/)
  assert.throws(() => renderTemplate('{{x}}'.repeat(11), { x: 'a'.repeat(1_000) }), /longer/)
  assert.throws(() => renderTemplate('a'.repeat(64_001), {}), /Template is longer/)
})

test('a field value is limited to 10,000 characters and a request body to 1,000,000', () => {
  const row = { x: 'a'.repeat(10_001) }
  assert.equal(renderTemplate('{{x}}', { x: 'a'.repeat(10_000) }).length, 10_000)
  assert.throws(() => renderTemplate('{{x}}', row), /output is longer than 10000/)
  assert.equal(renderTemplate('{{x}}', row, 1_000_000).length, 10_001)
})

test('counts the work of intermediate results that the template then throws away', () => {
  const grow = `default:${'a'.repeat(9_000)}${'|upper|lower'.repeat(6)}|replace:a:`
  assert.throws(() => renderTemplate(`{{x|${grow}}}`, {}), /too much work/)
  // The same total spread over many small placeholders.
  const many = `{{x|default:${'a'.repeat(400)}${'|trim'.repeat(5)}|replace:a:}}`.repeat(60)
  assert.throws(() => renderTemplate(many, {}), /too much work/)
})

test('one pull has a total rendering limit across rows and fields', () => {
  const render = createRowRenderer()
  const row = { x: 'a'.repeat(10_000) }
  for (let i = 0; i < 9_990; i++) render('{{x}}', row, 'name')
  assert.throws(() => {
    for (let i = 0; i < 10; i++) render('{{x}}', row, 'name')
  }, /this sync/)
  assert.equal(createRowRenderer()('{{x}}', row, 'name'), row.x)
})

test('renders that produce nothing still count toward the sync limit', () => {
  const render = createRowRenderer()
  const template = `{{${'x'.repeat(9_996)}}}`
  assert.throws(() => {
    for (let i = 0; i < 20_000; i++) render(template, {}, 'name')
  }, /this sync/)
})

test('an unclosed placeholder is scanned once', { timeout: 2000 }, () => {
  for (const template of [`{{${' '.repeat(3_000)}`, '{{'.repeat(30_000)]) {
    const started = performance.now()
    assert.equal(renderTemplate(template, {}, 1_000_000), template)
    assert.ok(performance.now() - started < 500)
  }
})
