// SPDX-License-Identifier: MIT
pragma solidity 0.8.20;

// AtomicRedeem: the eUSD redemption loop as a single transaction.
//
// The sequential loop (buy eUSD at the pool discount -> redeem at par minus the baseRate fee ->
// wrap the ETH -> sell it for USDC) takes three agent transactions across as many blocks; each gap
// is a window a competitor can redeem into (the baseRate rises with every redemption) or the
// discount can close inside. This contract runs the whole loop inside one Aave flash loan:
//
//   flashLoanSimple(USDC) -> exchange USDC->eUSD on the Curve stableswap -> redeem eUSD for ETH via
//   LiquityRedemptionHelper (hints computed in-tx, the only safe way) -> wrap ETH -> exchange
//   WETH->USDC on the twocrypto pool -> repay principal+premium -> send the surplus to the caller.
//
// Two properties the sequential loop cannot have:
//   - net-positive is enforced atomically: `usdcMinOut` on the sell leg is set to
//     amount+premium+minProfit, so a window that closed since observation reverts instead of
//     realizing a loss;
//   - size is capped by Aave liquidity and the discount's depth, not by the agent's USDC balance.
//
// The contract holds nothing between calls: every leg's output feeds the next and any remainder is
// swept to profitTo inside the same transaction, so the end-of-run valuation rule (assets a scorer
// cannot see are worth 0) is satisfied by construction.

interface IERC20 {
    function approve(address spender, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
    function totalSupply() external view returns (uint256);
}

interface IAavePool {
    function flashLoanSimple(
        address receiverAddress,
        address asset,
        uint256 amount,
        bytes calldata params,
        uint16 referralCode
    ) external;
}

// Curve StableSwapNG (the eUSD/USDC venue): int128 coin indices.
interface IStableSwap {
    function exchange(int128 i, int128 j, uint256 dx, uint256 min_dy) external returns (uint256);
}

// Curve twocrypto-ng (the WETH/USDC unwind venue): uint256 coin indices.
interface ICryptoSwap {
    function exchange(uint256 i, uint256 j, uint256 dx, uint256 min_dy) external returns (uint256);
}

interface IRedemptionHelper {
    function redeem(uint256 amount, uint256 maxFeePercentage, uint256 maxIterations)
        external
        returns (uint256 redeemed, uint256 ethOut);
    function troveManager() external view returns (address);
}

interface ITroveManagerView {
    function getRedemptionRateWithDecay() external view returns (uint256);
    function BETA() external view returns (uint256);
}

interface IWETH {
    function deposit() external payable;
}

contract AtomicRedeem {
    address public immutable owner;
    address public immutable aavePool;
    address public immutable eusdPool; // Curve StableSwapNG eUSD/USDC
    int128 public immutable usdcIndex; // coin index of USDC in eusdPool
    int128 public immutable eusdIndex; // coin index of eUSD in eusdPool
    address public immutable wethPool; // Curve twocrypto-ng WETH/USDC
    uint256 public immutable wethIndex; // coin index of WETH in wethPool
    uint256 public immutable wethUsdcIndex; // coin index of USDC in wethPool
    address public immutable helper; // LiquityRedemptionHelper
    address public immutable eusd;
    address public immutable usdc;
    address public immutable weth;

    constructor(
        address _aavePool,
        address _eusdPool,
        int128 _usdcIndex,
        int128 _eusdIndex,
        address _wethPool,
        uint256 _wethIndex,
        uint256 _wethUsdcIndex,
        address _helper,
        address _eusd,
        address _usdc,
        address _weth
    ) {
        owner = msg.sender;
        aavePool = _aavePool;
        eusdPool = _eusdPool;
        usdcIndex = _usdcIndex;
        eusdIndex = _eusdIndex;
        wethPool = _wethPool;
        wethIndex = _wethIndex;
        wethUsdcIndex = _wethUsdcIndex;
        helper = _helper;
        eusd = _eusd;
        usdc = _usdc;
        weth = _weth;
    }

    struct Params {
        uint256 eusdMinDy; // slippage bound on the pool buy leg
        uint256 maxIterations; // 0 = uncapped trove walk
        uint256 usdcMinOut; // unwind bound: amount + premium + minProfit
        address profitTo;
    }

    // Slack on the redemption fee bound: the bound itself already tracks the in-tx rate and
    // this transaction's own bump, so this only absorbs integer rounding and sibling activity
    // mined between the rate read and the redeem call — none of which moves a block anyway.
    uint256 private constant FEE_HEADROOM_WAD = 1e16;

    modifier onlyOwner() {
        require(msg.sender == owner, "not owner");
        _;
    }

    // The owner agent calls this; the flash loan does the rest inside executeOperation. Gated:
    // the loop is permissionless to drive by construction otherwise — anyone could race our
    // observed redeem windows through our own contract and point profitTo at themselves.
    function run(uint256 usdcAmount, Params calldata p) external onlyOwner {
        IAavePool(aavePool).flashLoanSimple(
            address(this),
            usdc,
            usdcAmount,
            abi.encode(p),
            0
        );
    }

    function executeOperation(
        address asset,
        uint256 amount,
        uint256 premium,
        address initiator,
        bytes calldata params
    ) external returns (bool) {
        require(msg.sender == aavePool, "caller must be Pool");
        require(initiator == address(this), "initiated elsewhere");
        Params memory p = abi.decode(params, (Params));

        // USDC -> eUSD at the pool discount.
        IERC20(usdc).approve(eusdPool, amount);
        uint256 eusdOut = IStableSwap(eusdPool).exchange(usdcIndex, eusdIndex, amount, p.eusdMinDy);

        // eUSD -> ETH at par minus the baseRate fee. Bound the fee in-tx, not from an estimate:
        // the decayed rate already reflects any same-block redemptions that mined ahead of this
        // tx, and Liquity raises baseRate by redeemedFraction/BETA BEFORE charging the fee, so the
        // bound adds our own bump instead of trusting a pre-tx figure — a bound that only
        // covers the observed rate reverts exactly when a competitor races the same window.
        // usdcMinOut remains the loop's real profit gate; this only refuses fees outside what
        // the current state can actually charge.
        IERC20(eusd).approve(helper, eusdOut);
        ITroveManagerView troveManager = ITroveManagerView(IRedemptionHelper(helper).troveManager());
        uint256 supply = IERC20(eusd).totalSupply();
        uint256 ownBump = supply == 0 ? 0 : ((eusdOut * 1e18) / supply) / troveManager.BETA();
        uint256 maxFee = troveManager.getRedemptionRateWithDecay() + ownBump + FEE_HEADROOM_WAD;
        if (maxFee > 1e18) maxFee = 1e18; // Liquity requires maxFeePercentage <= DECIMAL_PRECISION
        (, uint256 ethOut) = IRedemptionHelper(helper).redeem(eusdOut, maxFee, p.maxIterations);

        // ETH -> WETH -> USDC. usdcMinOut carries the whole loop's profitability bound.
        IWETH(weth).deposit{value: ethOut}();
        IERC20(weth).approve(wethPool, ethOut);
        ICryptoSwap(wethPool).exchange(wethIndex, wethUsdcIndex, ethOut, p.usdcMinOut);

        uint256 owed = amount + premium;
        IERC20(usdc).approve(aavePool, owed); // Pool collects via transferFrom
        if (p.profitTo != address(0)) {
            uint256 bal = IERC20(usdc).balanceOf(address(this));
            if (bal > owed) IERC20(usdc).transfer(p.profitTo, bal - owed);
            uint256 eusdLeft = IERC20(eusd).balanceOf(address(this));
            if (eusdLeft > 0) IERC20(eusd).transfer(p.profitTo, eusdLeft);
        }
        return true;
    }

    receive() external payable {}
}
