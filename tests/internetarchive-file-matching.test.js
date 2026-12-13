import test from 'node:test';
import assert from 'node:assert/strict';
import {
    matchesEpisodeFile,
    matchesMultiEpisodeFile,
    fileNamesWork,
    buildDownloadUrl,
    toComparableYear
} from '../lib/http-streams/providers/internetarchive/search.js';

test('matches the episode across the naming styles archive uploaders use', () => {
    assert.ok(matchesEpisodeFile('Star Trek Voyager S02E09 - Tattoo - DVD 720p24 hevc ddp51.mkv', 2, 9));
    assert.ok(matchesEpisodeFile('Star Trek Voyager S1 E3 - Time and Again.mp4', 1, 3));
    assert.ok(matchesEpisodeFile('Star Trek_ Voyager_S01E03_Parrallax.mp4', 1, 3));
    assert.ok(matchesEpisodeFile('Some Show 2x07 The One With The Thing.avi', 2, 7));
    // Season only exists as a parent directory.
    assert.ok(matchesEpisodeFile('Season 3/04 - The Fourth One.mkv', 3, 4));
    assert.ok(matchesEpisodeFile('Season 3/Episode 4.mkv', 3, 4));
});

test('does not match a neighbouring episode or the wrong season', () => {
    assert.ok(!matchesEpisodeFile('Star Trek Voyager S02E09 - Tattoo.mkv', 2, 10));
    assert.ok(!matchesEpisodeFile('Star Trek Voyager S02E09 - Tattoo.mkv', 3, 9));
    // A bare number is only trusted when a parent directory names the season.
    assert.ok(!matchesEpisodeFile('04 - The Fourth One.mkv', 3, 4));
});

test('treats a multi-episode file as a hit for every episode it contains', () => {
    const name = 'Star Trek Voyager S01E01E02 - The Caretaker - Laserdisc 720p24 hevc aac51.mkv';
    assert.ok(matchesMultiEpisodeFile(name, 1, 1));
    assert.ok(matchesMultiEpisodeFile(name, 1, 2));
    assert.ok(!matchesMultiEpisodeFile(name, 1, 3));
    assert.ok(!matchesMultiEpisodeFile(name, 2, 1));
});

test('recognises the title inside a run-together filename', () => {
    // The word-based containsWords cannot see into "NightOfTheLivingDead"; the
    // compacted comparison is what keeps this item's files.
    assert.ok(fileNamesWork('NightOfTheLivingDead_1080p.mkv', 'Night of the Living Dead'));
    assert.ok(fileNamesWork('Night of the Living Dead.mp4', 'Night of the Living Dead'));
    assert.ok(!fileNamesWork('Plan 9 from Outer Space.mp4', 'Night of the Living Dead'));
});

test('encodes each path segment of a download URL separately', () => {
    assert.equal(
        buildDownloadUrl('star-trek-voyager-laserdisc-720p-24', 'Season 2/S02E09 - Tattoo.mkv'),
        'https://archive.org/download/star-trek-voyager-laserdisc-720p-24/Season%202/S02E09%20-%20Tattoo.mkv'
    );
    // A `&` in a filename must survive as %26, not as a query separator.
    assert.equal(
        buildDownloadUrl('item', 'Tom & Jerry.mp4'),
        'https://archive.org/download/item/Tom%20%26%20Jerry.mp4'
    );
});

test('reads a year out of whatever shape Cinemeta supplies', () => {
    // Series carry a RANGE STRING, and comparing that to a numeric item year made
    // `===` always false and `Math.abs(a - b)` NaN — the year signal was dead.
    assert.equal(toComparableYear('1995\u20132001'), 1995);
    assert.equal(toComparableYear('1995-2001'), 1995);
    assert.equal(toComparableYear('2019-'), 2019);
    assert.equal(toComparableYear(1968), 1968);
    assert.equal(toComparableYear('1968'), 1968);
    assert.equal(toComparableYear(null), null);
    assert.equal(toComparableYear('unknown'), null);
});
