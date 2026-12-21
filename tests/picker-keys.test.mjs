import test from 'node:test';
import assert from 'node:assert/strict';
import { focusModelOption, focusModelTab } from '../src/model-navigation.mjs';

test('modified, composed or already handled keys cannot switch sources or steal focus from search', () => {
  const unexpected = () => assert.fail('navigation should leave this event alone');
  const button = { click: unexpected, focus: unexpected };
  const list = { ownerDocument: {}, querySelectorAll: () => [button] };
  button.parentElement = list;
  for (const flag of ['ctrlKey','altKey','metaKey','shiftKey','isComposing','defaultPrevented']) {
    const event = { [flag]: true, preventDefault: unexpected, currentTarget: button, target: { tagName: 'INPUT' } };
    focusModelTab({ ...event, key: 'ArrowLeft' });
    focusModelOption({ ...event, key: 'ArrowDown' }, list);
  }
  focusModelOption({ key:'ArrowDown', nativeEvent:{ isComposing:true }, preventDefault:unexpected }, list);
});
