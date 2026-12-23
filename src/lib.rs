#![no_std]
//! Agent policy vault (Soroban).
//!
//! An owner funds this vault and sets a spending policy for one buyer
//! agent: a per-call cap, a daily cap, an allowlist of
//! (seller, listing) pairs, and an expiry timestamp. The agent can then
//! pay for API listings through `spend`, but the vault itself — on-chain,
//! not a gateway server — rejects every payment that falls outside the
//! policy. The owner never hands the agent a wallet key with unrestricted
//! funds; the agent's key can only move money the policy allows.
//!
//! Amounts are in the token's smallest unit (for Stellar USDC/PYUSD/USDY
//! SACs that is 7 decimals, so 1_000_000 = 0.10 dollars).

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, Env,
    String, Vec,
};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    InvalidAmount = 3,
    InvalidPolicy = 4,
    PolicyExpired = 5,
    PerCallCapExceeded = 6,
    DailyCapExceeded = 7,
    NotAllowlisted = 8,
    InsufficientVaultBalance = 9,
}

/// One allowlisted purchase target: a specific listing sold by a specific
/// seller address. Both must match for a spend to pass.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AllowEntry {
    pub seller: Address,
    pub listing: String,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Policy {
    /// Maximum amount for a single `spend` call.
    pub per_call_cap: i128,
    /// Maximum total amount per UTC day.
    pub daily_cap: i128,
    /// Unix timestamp after which every spend is rejected.
    pub expiry: u64,
    pub allowlist: Vec<AllowEntry>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultState {
    pub owner: Address,
    pub agent: Address,
    pub token: Address,
    pub policy: Policy,
    /// Amount already spent in `spent_day` (UTC day number).
    pub spent_today: i128,
    pub spent_day: u64,
    /// Current token balance held by the vault.
    pub balance: i128,
}

#[contractevent]
pub struct PolicySetEvent {
    pub per_call_cap: i128,
    pub daily_cap: i128,
    pub expiry: u64,
}

#[contractevent]
pub struct SpendEvent {
    #[topic]
    pub seller: Address,
    pub listing: String,
    pub amount: i128,
    pub spent_today: i128,
}

#[contracttype]
enum DataKey {
    Owner,
    Agent,
    Token,
    Policy,
    SpentToday,
    SpentDay,
}

const SECONDS_PER_DAY: u64 = 86_400;

#[contract]
pub struct PolicyVault;

#[contractimpl]
impl PolicyVault {
    /// One-time setup. Default policy denies everything (zero caps, zero
    /// expiry, empty allowlist) until the owner calls `set_policy`.
    pub fn initialize(env: Env, owner: Address, agent: Address, token: Address) -> Result<(), Error> {
        if env.storage().instance().has(&DataKey::Owner) {
            return Err(Error::AlreadyInitialized);
        }
        owner.require_auth();
        let s = env.storage().instance();
        s.set(&DataKey::Owner, &owner);
        s.set(&DataKey::Agent, &agent);
        s.set(&DataKey::Token, &token);
        s.set(
            &DataKey::Policy,
            &Policy {
                per_call_cap: 0,
                daily_cap: 0,
                expiry: 0,
                allowlist: Vec::new(&env),
            },
        );
        s.set(&DataKey::SpentToday, &0i128);
        s.set(&DataKey::SpentDay, &0u64);
        Ok(())
    }

    /// Owner replaces the spending policy. Already-spent amounts for the
    /// current day are kept, so tightening the daily cap takes effect
    /// immediately.
    pub fn set_policy(env: Env, policy: Policy) -> Result<(), Error> {
        Self::owner(&env)?.require_auth();
        if policy.per_call_cap < 0 || policy.daily_cap < 0 {
            return Err(Error::InvalidPolicy);
        }
        env.storage().instance().set(&DataKey::Policy, &policy);
        PolicySetEvent {
            per_call_cap: policy.per_call_cap,
            daily_cap: policy.daily_cap,
            expiry: policy.expiry,
        }
        .publish(&env);
        Ok(())
    }

    /// Owner rotates the agent key allowed to call `spend`.
    pub fn set_agent(env: Env, agent: Address) -> Result<(), Error> {
        Self::owner(&env)?.require_auth();
        env.storage().instance().set(&DataKey::Agent, &agent);
        Ok(())
    }

    /// Owner funds the vault.
    pub fn deposit(env: Env, amount: i128) -> Result<(), Error> {
        let owner = Self::owner(&env)?;
        owner.require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        Self::token_client(&env)?.transfer(&owner, &env.current_contract_address(), &amount);
        Ok(())
    }

    /// Owner reclaims vault funds at any time. The agent has no such path.
    pub fn withdraw(env: Env, amount: i128) -> Result<(), Error> {
        let owner = Self::owner(&env)?;
        owner.require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        Self::token_client(&env)?.transfer(&env.current_contract_address(), &owner, &amount);
        Ok(())
    }

    /// Agent pays `amount` to `seller` for `listing`. Every policy rule is
    /// checked here, on-chain, before any token moves; a violation rejects
    /// the whole transaction with a specific error.
    pub fn spend(env: Env, seller: Address, listing: String, amount: i128) -> Result<(), Error> {
        let agent = Self::agent(&env)?;
        agent.require_auth();

        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let policy = Self::policy(&env)?;
        let now = env.ledger().timestamp();
        if now > policy.expiry {
            return Err(Error::PolicyExpired);
        }
        if amount > policy.per_call_cap {
            return Err(Error::PerCallCapExceeded);
        }
        let mut allowed = false;
        for entry in policy.allowlist.iter() {
            if entry.seller == seller && entry.listing == listing {
                allowed = true;
                break;
            }
        }
        if !allowed {
            return Err(Error::NotAllowlisted);
        }

        let today = now / SECONDS_PER_DAY;
        let s = env.storage().instance();
        let spent_day: u64 = s.get(&DataKey::SpentDay).unwrap_or(0);
        let spent_today: i128 = if spent_day == today {
            s.get(&DataKey::SpentToday).unwrap_or(0)
        } else {
            0
        };
        let new_spent = spent_today.checked_add(amount).ok_or(Error::DailyCapExceeded)?;
        if new_spent > policy.daily_cap {
            return Err(Error::DailyCapExceeded);
        }

        let token_client = Self::token_client(&env)?;
        if token_client.balance(&env.current_contract_address()) < amount {
            return Err(Error::InsufficientVaultBalance);
        }

        s.set(&DataKey::SpentDay, &today);
        s.set(&DataKey::SpentToday, &new_spent);
        token_client.transfer(&env.current_contract_address(), &seller, &amount);
        SpendEvent {
            seller,
            listing,
            amount,
            spent_today: new_spent,
        }
        .publish(&env);
        Ok(())
    }

    /// Full public state, for dashboards and judges: who owns it, who the
    /// agent is, the policy, today's spend, and the vault balance.
    pub fn get_state(env: Env) -> Result<VaultState, Error> {
        let today = env.ledger().timestamp() / SECONDS_PER_DAY;
        let s = env.storage().instance();
        let spent_day: u64 = s.get(&DataKey::SpentDay).unwrap_or(0);
        let spent_today: i128 = if spent_day == today {
            s.get(&DataKey::SpentToday).unwrap_or(0)
        } else {
            0
        };
        Ok(VaultState {
            owner: Self::owner(&env)?,
            agent: Self::agent(&env)?,
            token: Self::token(&env)?,
            policy: Self::policy(&env)?,
            spent_today,
            spent_day: today,
            balance: Self::token_client(&env)?.balance(&env.current_contract_address()),
        })
    }
}

impl PolicyVault {
    fn owner(env: &Env) -> Result<Address, Error> {
        env.storage()
            .instance()
            .get(&DataKey::Owner)
            .ok_or(Error::NotInitialized)
    }
    fn agent(env: &Env) -> Result<Address, Error> {
        env.storage()
            .instance()
            .get(&DataKey::Agent)
            .ok_or(Error::NotInitialized)
    }
    fn token(env: &Env) -> Result<Address, Error> {
        env.storage()
            .instance()
            .get(&DataKey::Token)
            .ok_or(Error::NotInitialized)
    }
    fn policy(env: &Env) -> Result<Policy, Error> {
        env.storage()
            .instance()
            .get(&DataKey::Policy)
            .ok_or(Error::NotInitialized)
    }
    fn token_client(env: &Env) -> Result<token::TokenClient<'_>, Error> {
        Ok(token::TokenClient::new(env, &Self::token(env)?))
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::testutils::{Address as _, Ledger as _};
    use soroban_sdk::{vec, String};

    const NOW: u64 = 1_767_225_600; // 2026-01-01T00:00:00Z
    const DAY: u64 = 86_400;

    struct Fixture {
        env: Env,
        client: PolicyVaultClient<'static>,
        token_client: token::TokenClient<'static>,
        owner: Address,
        agent: Address,
        seller: Address,
        stranger: Address,
    }

    fn setup() -> Fixture {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(NOW);

        let owner = Address::generate(&env);
        let agent = Address::generate(&env);
        let seller = Address::generate(&env);
        let stranger = Address::generate(&env);

        let sac = env.register_stellar_asset_contract_v2(owner.clone());
        let token_client = token::TokenClient::new(&env, &sac.address());
        token::StellarAssetClient::new(&env, &sac.address()).mint(&owner, &10_000_000);

        let contract_id = env.register(PolicyVault, ());
        let client = PolicyVaultClient::new(&env, &contract_id);
        client.initialize(&owner, &agent, &sac.address());
        client.deposit(&5_000_000);
        client.set_policy(&Policy {
            per_call_cap: 1_000_000,  // 0.10 per call
            daily_cap: 2_500_000,     // 0.25 per day
            expiry: NOW + 7 * DAY,
            allowlist: vec![
                &env,
                AllowEntry {
                    seller: seller.clone(),
                    listing: String::from_str(&env, "price-feed"),
                },
            ],
        });

        Fixture {
            env,
            client,
            token_client,
            owner,
            agent,
            seller,
            stranger,
        }
    }

    fn listing(env: &Env) -> String {
        String::from_str(env, "price-feed")
    }

    #[test]
    fn spend_within_policy_succeeds_and_moves_tokens() {
        let f = setup();
        f.client.spend(&f.seller, &listing(&f.env), &400_000);
        assert_eq!(f.token_client.balance(&f.seller), 400_000);
        let state = f.client.get_state();
        assert_eq!(state.spent_today, 400_000);
        assert_eq!(state.balance, 5_000_000 - 400_000);
        assert_eq!(state.owner, f.owner);
        assert_eq!(state.agent, f.agent);
    }

    #[test]
    fn spend_over_per_call_cap_is_rejected() {
        let f = setup();
        assert_eq!(
            f.client.try_spend(&f.seller, &listing(&f.env), &1_000_001),
            Err(Ok(Error::PerCallCapExceeded))
        );
        assert_eq!(f.token_client.balance(&f.seller), 0);
    }

    #[test]
    fn spend_to_unlisted_seller_is_rejected() {
        let f = setup();
        assert_eq!(
            f.client.try_spend(&f.stranger, &listing(&f.env), &100_000),
            Err(Ok(Error::NotAllowlisted))
        );
    }

    #[test]
    fn spend_for_unlisted_listing_is_rejected() {
        let f = setup();
        let other = String::from_str(&f.env, "premium-feed");
        assert_eq!(
            f.client.try_spend(&f.seller, &other, &100_000),
            Err(Ok(Error::NotAllowlisted))
        );
    }

    #[test]
    fn daily_cap_accumulates_and_resets_next_day() {
        let f = setup();
        f.client.spend(&f.seller, &listing(&f.env), &1_000_000);
        f.client.spend(&f.seller, &listing(&f.env), &1_000_000);
        // 2.0 spent of 2.5 daily cap; another 1.0 would exceed it.
        assert_eq!(
            f.client.try_spend(&f.seller, &listing(&f.env), &1_000_000),
            Err(Ok(Error::DailyCapExceeded))
        );
        // Exactly up to the cap is fine.
        f.client.spend(&f.seller, &listing(&f.env), &500_000);
        assert_eq!(f.client.get_state().spent_today, 2_500_000);
        // Next UTC day the counter resets.
        f.env.ledger().set_timestamp(NOW + DAY);
        assert_eq!(f.client.get_state().spent_today, 0);
        f.client.spend(&f.seller, &listing(&f.env), &1_000_000);
        assert_eq!(f.client.get_state().spent_today, 1_000_000);
    }

    #[test]
    fn expired_policy_rejects_everything() {
        let f = setup();
        f.env.ledger().set_timestamp(NOW + 7 * DAY + 1);
        assert_eq!(
            f.client.try_spend(&f.seller, &listing(&f.env), &100_000),
            Err(Ok(Error::PolicyExpired))
        );
    }

    #[test]
    fn default_policy_denies_until_owner_sets_one() {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(NOW);
        let owner = Address::generate(&env);
        let agent = Address::generate(&env);
        let seller = Address::generate(&env);
        let sac = env.register_stellar_asset_contract_v2(owner.clone());
        token::StellarAssetClient::new(&env, &sac.address()).mint(&owner, &1_000_000);
        let client = PolicyVaultClient::new(&env, &env.register(PolicyVault, ()));
        client.initialize(&owner, &agent, &sac.address());
        client.deposit(&1_000_000);
        // Expiry 0 is in the past: deny by default.
        assert_eq!(
            client.try_spend(&seller, &listing(&env), &1),
            Err(Ok(Error::PolicyExpired))
        );
    }

    #[test]
    fn zero_and_negative_amounts_are_rejected() {
        let f = setup();
        assert_eq!(
            f.client.try_spend(&f.seller, &listing(&f.env), &0),
            Err(Ok(Error::InvalidAmount))
        );
        assert_eq!(
            f.client.try_spend(&f.seller, &listing(&f.env), &-5),
            Err(Ok(Error::InvalidAmount))
        );
        assert_eq!(f.client.try_deposit(&0), Err(Ok(Error::InvalidAmount)));
    }

    #[test]
    fn spend_beyond_vault_balance_is_rejected() {
        let f = setup();
        f.client.withdraw(&4_800_000); // leave 0.02 in the vault
        assert_eq!(
            f.client.try_spend(&f.seller, &listing(&f.env), &400_000),
            Err(Ok(Error::InsufficientVaultBalance))
        );
    }

    #[test]
    fn owner_can_withdraw_and_rotate_agent() {
        let f = setup();
        let new_agent = Address::generate(&f.env);
        f.client.set_agent(&new_agent);
        assert_eq!(f.client.get_state().agent, new_agent);
        let before = f.token_client.balance(&f.owner);
        f.client.withdraw(&5_000_000);
        assert_eq!(f.token_client.balance(&f.owner), before + 5_000_000);
        assert_eq!(f.client.get_state().balance, 0);
    }

    #[test]
    fn double_initialize_is_rejected() {
        let f = setup();
        assert_eq!(
            f.client.try_initialize(&f.owner, &f.agent, &f.token_client.address),
            Err(Ok(Error::AlreadyInitialized))
        );
    }

    #[test]
    fn negative_caps_are_rejected() {
        let f = setup();
        let bad = Policy {
            per_call_cap: -1,
            daily_cap: 1,
            expiry: NOW + DAY,
            allowlist: Vec::new(&f.env),
        };
        assert_eq!(f.client.try_set_policy(&bad), Err(Ok(Error::InvalidPolicy)));
    }
}
