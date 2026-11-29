# Giggs: product scope (v1)

## Problem
Booking a plumber, electrician, or carpenter in India means calling around, bargaining, and trusting a stranger in your home. Workers lose time to travel and idle gaps. Society residents book the same trades separately, building by building.

## Users
- **Customer**: books a service, approves any price change, pays, rates, can claim warranty.
- **Worker**: verified by KYC, sets availability, claims jobs, arrives with an OTP, quotes extra work, completes, gets paid.
- **Society admin**: approves residents, creates drives (batched demand), earns a commission per society job.
- **Ops (super_admin)**: reviews warranty claims and disputes, assigns rework, handles incidents.

## Two ways to book
1. **On-demand**: customer books, nearby eligible workers are offered the job in waves, the first valid claim wins.
2. **Society drive**: admin creates a drive and shares a link; approved residents add demand; one worker claims the whole drive.

## In scope for v1
- Customer booking with service, location, optional photo
- Worker onboarding with KYC, skills, availability, live location
- Dispatch in waves with an atomic first-claim-wins
- On-site arrival OTP, price revision with customer approval, completion with photo
- Payment, split, payouts, 48-hour warranty hold
- Warranty claim with manual rework assignment by ops
- Society membership approval and drives
- Ratings, disputes, SOS and report
- Minimal ops console

## Out of scope for v1 (do not build)
Ads, gift cards, dynamic distance pricing, 24/7 live support (ops hours only), native mobile apps (web app first), in-app calling, multi-city operations, subscriptions, worker scheduling marketplace.

## Pilot success measures
- Zero double assignments under load (absolute)
- p95 time from booking to worker assigned (baseline in pilot, then set a target)
- Median time from offer to claim
- Warranty claim rate, compared with the break-even rate in `docs/MONEY_FLOW.md`
- Share of society jobs completed by the drive's claiming worker
