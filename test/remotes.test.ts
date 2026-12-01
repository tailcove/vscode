import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Source } from '../src/api';
import { repositoryFromRemote, sameRepository } from '../src/remotes';
import { orderForPicker, resolveSource, sourcesForRemotes } from '../src/sources';

function source(id: string, repository: string | null): Source {
  return { id, name: id, platform: null, environment: null, repository };
}

describe('repositoryFromRemote', () => {
  it('reads https, ssh and scp-like remotes', () => {
    assert.equal(repositoryFromRemote('https://github.com/Acme/CarNetwork.git'), 'acme/carnetwork');
    assert.equal(repositoryFromRemote('https://github.com/acme/carnetwork'), 'acme/carnetwork');
    assert.equal(repositoryFromRemote('git@github.com:Acme/carnetwork.git'), 'acme/carnetwork');
    assert.equal(repositoryFromRemote('ssh://git@github.com:22/acme/carnetwork.git'), 'acme/carnetwork');
    assert.equal(repositoryFromRemote('https://user:token@gitlab.com/group/sub/app.git'), 'group/sub/app');
  });

  it('gives null for something without an owner and a name', () => {
    assert.equal(repositoryFromRemote(''), null);
    assert.equal(repositoryFromRemote('https://github.com/acme'), null);
    assert.equal(repositoryFromRemote('/local/path'), null);
  });

  it('matches nested paths by their last two segments', () => {
    assert.equal(sameRepository('group/sub/app', 'sub/app'), true);
    assert.equal(sameRepository('acme/app', 'ACME/App'), true);
    assert.equal(sameRepository('acme/app', 'other/app'), false);
  });
});

describe('picking a source by repository', () => {
  const sources = [source('src_prod', 'acme/carnetwork'), source('src_web', 'acme/web'), source('src_none', null)];

  it('picks the one source whose repository is the remote', () => {
    assert.deepEqual(resolveSource('', null, sources, ['acme/web']), { kind: 'chosen', source: sources[1], from: 'repository' });
  });

  it('still lets the setting and the remembered choice win', () => {
    assert.equal(resolveSource('src_none', null, sources, ['acme/web']).kind, 'chosen');
    assert.deepEqual(resolveSource('', 'src_prod', sources, ['acme/web']), { kind: 'chosen', source: sources[0], from: 'remembered' });
  });

  it('needs a choice when two sources share the repository', () => {
    const both = [...sources, source('src_staging', 'acme/carnetwork')];

    assert.deepEqual(resolveSource('', null, both, ['acme/carnetwork']), { kind: 'needsChoice' });
    assert.deepEqual(
      sourcesForRemotes(both, ['acme/carnetwork']).map((s) => s.id),
      ['src_prod', 'src_staging'],
    );
    assert.deepEqual(
      orderForPicker(both, ['acme/carnetwork']).map((item) => [item.source.id, item.matchesRepository]),
      [
        ['src_prod', true],
        ['src_staging', true],
        ['src_web', false],
        ['src_none', false],
      ],
    );
  });
});
