import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { repoRelativePath } from '../src/paths';

const posix = { caseInsensitive: false };
const windows = { caseInsensitive: true };

describe('repoRelativePath', () => {
  it('makes a POSIX path relative to its repository', () => {
    assert.equal(repoRelativePath('/home/sam/shop/app/Jobs/ChargeCard.php', ['/home/sam/shop'], posix), 'app/Jobs/ChargeCard.php');
    assert.equal(repoRelativePath('/home/sam/shop/app/Jobs/ChargeCard.php', ['/home/sam/shop/'], posix), 'app/Jobs/ChargeCard.php');
  });

  it('returns null outside every root, and for the root itself', () => {
    assert.equal(repoRelativePath('/tmp/scratch.php', ['/home/sam/shop'], posix), null);
    assert.equal(repoRelativePath('/home/sam/shop', ['/home/sam/shop'], posix), null);
    assert.equal(repoRelativePath('/home/sam/shop', [], posix), null);
  });

  it('does not match a sibling folder that shares a prefix', () => {
    assert.equal(repoRelativePath('/home/sam/shop-old/app.php', ['/home/sam/shop'], posix), null);
  });

  it('prefers the deepest root, so a submodule wins', () => {
    const roots = ['/work/mono', '/work/mono/packages/client'];

    assert.equal(repoRelativePath('/work/mono/packages/client/src/index.ts', roots, posix), 'src/index.ts');
    assert.equal(repoRelativePath('/work/mono/app/main.ts', roots, posix), 'app/main.ts');
  });

  it('handles Windows paths with backslashes and either drive case', () => {
    assert.equal(repoRelativePath('C:\\Users\\sam\\shop\\app\\Jobs\\ChargeCard.php', ['c:\\Users\\sam\\shop'], windows), 'app/Jobs/ChargeCard.php');
    assert.equal(repoRelativePath('/c:/Users/Sam/Shop/src/a.ts', ['/C:/Users/sam/shop'], windows), 'src/a.ts');
  });

  it('respects case on a case-sensitive file system', () => {
    assert.equal(repoRelativePath('/Work/App/a.ts', ['/work/app'], posix), null);
  });

  it('collapses doubled separators', () => {
    assert.equal(repoRelativePath('/work//app///src/a.ts', ['/work/app'], posix), 'src/a.ts');
  });
});
