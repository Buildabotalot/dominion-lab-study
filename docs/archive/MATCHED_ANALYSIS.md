# Comparing continuing and fresh players

The Muse design scheduled 50 deals with two attempts per deal. The continuing player kept the previous session. The other player started fresh. Both saw the same starting seat and initial deal within each pair. The [interface changed](OPENROUTER_PILOT.md) after the first pair.

Keep every scheduled slot visible. Compare outright wins within complete pairs. Draws add no wins. Report forfeits and unobserved boards separately. Bound missing outcomes by letting each unobserved side win or lose. The [analysis](../../app/scripts/matched-analysis.js) checks recorded actions against the available menu and finds the first differing selection.

The [milestone analysis](../../app/scripts/matched-milestones.js) also counts events before forfeits. Report how often a player reached the milestone alongside the mean turn among those who did.
