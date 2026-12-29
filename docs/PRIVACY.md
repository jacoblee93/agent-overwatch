# Privacy policy

AgentOverwatch (the watch app, its iPhone companion and the complication) has no accounts, no analytics, no ads and no tracking.

## What stays between your watch and your Mac

Threads, prompts, approvals, answers, agent output, Linear issues and pull requests go straight between your watch and the bridge on your own Mac, over a connection only those two can read (mutual TLS with certificates made when you pair). None of it passes through anything run by the developer.

## The camera

The iPhone app uses the camera only while you scan a pairing code. The picture is read on your iPhone, and nothing from it is saved or sent; the code goes to your watch. You can say no and use the iPhone's Camera app instead.

## What the push relay sees

If your bridge has no Apple push key of its own, notifications go through the developer's relay (the code is in [relay/](../relay)), on Cloudflare:

- **Your watch's push token**, and a random ID for your bridge. These are kept so the bridge can send notifications to your watch. They're deleted after 90 days without a notification, or straight away if Apple says the token is no longer valid.
- **An App Attest key ID and public key**, which prove registrations come from the genuine app. They're deleted after a year unused.
- **Each notification as it's sent**: a title, a subtitle, a short body and a few IDs, which go on to Apple. They aren't stored or logged.
- **Your IP address**, briefly, to rate-limit requests. It isn't stored.

None of this is linked to who you are, sold, or shared with anyone except Apple (to deliver notifications) and Cloudflare (which runs the relay).

To stop using the relay, unpair the watch from your bridge, or give the bridge its own Apple push key.

## Contact

Questions: open an issue at [github.com/jacoblee93/agent-overwatch](https://github.com/jacoblee93/agent-overwatch/issues).
