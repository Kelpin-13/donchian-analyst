//+------------------------------------------------------------------+
//| AccountGuard.mqh: the account drawdown stop, shared by both EAs. |
//|                                                                  |
//| The highest equity either EA has seen is kept in the terminal    |
//| global variable DG_PEAK. When equity falls the given % below it, |
//| DG_KILL is set to 1: both EAs then close their trades and send   |
//| nothing new (their existing kill switch), until the owner sets   |
//| DG_KILL back to 0 in F3. To count from today's equity again,     |
//| delete DG_PEAK there too. Owner decision 6 Nov 2026: 15%.        |
//|                                                                  |
//| OppositeOpen: never a buy and a sell on gold at the same time,   |
//| across both EAs (owner, 17 Dec 2026). The first trade in wins:   |
//| an entry against an open position is skipped, not the open one   |
//| closed.                                                          |
//+------------------------------------------------------------------+

// "" while the account is inside the limit; otherwise what happened, for one KILL_SWITCH journal row.
// Already stopped (DG_KILL = 1) or a 0 limit: nothing to do. Equity 0 means MT5 has no account data yet.
string DrawdownStop(const double maxPct)
  {
   if(maxPct <= 0) return "";
   if(GlobalVariableCheck("DG_KILL") && GlobalVariableGet("DG_KILL") == 1) return "";
   double eq = AccountInfoDouble(ACCOUNT_EQUITY);
   if(eq <= 0) return "";
   double peak = GlobalVariableCheck("DG_PEAK") ? GlobalVariableGet("DG_PEAK") : 0;
   if(eq > peak) { GlobalVariableSet("DG_PEAK", eq); return ""; }
   if(eq >= peak * (1 - maxPct / 100)) return "";
   GlobalVariableSet("DG_KILL", 1);
   GlobalVariablesFlush();
   return "account stop: equity " + DoubleToString(eq, 2) + " is " + DoubleToString((1 - eq / peak) * 100, 1) +
          "% below its peak of " + DoubleToString(peak, 2) + " (limit " + DoubleToString(maxPct, 1) +
          "%). Both EAs close and stop; set DG_KILL to 0 in F3 to start again";
  }

// Who a magic number belongs to, for the journal.
string MagicName(const long magic)
  {
   if(magic == 20261009) return "H4 Donchian";
   if(magic == 20261014) return "New York ORB";                    // GoldIntraday: 20261013 + the strategy's number
   if(magic == 20261015) return "Asian range breakout";
   if(magic == 20261016) return "Dual Thrust";
   if(magic == 20261017) return "R-Breaker";
   if(magic == 20261018) return "Momentum 16:00";
   if(magic == 20261019) return "Momentum 20:00";
   if(magic == 0) return "a manual trade";
   return "magic " + IntegerToString(magic);
  }

// "" when no position on this symbol runs against dir (1 buy, -1 sell); otherwise which one does. Both EAs ask before
// every entry and every resting entry order. The asking strategy's own position (ownMagic) is left out: Dual Thrust's
// stop-and-reverse order sits at its own stop, which closes the old trade at the same level.
string OppositeOpen(const int dir, const long ownMagic)
  {
   for(int i = PositionsTotal() - 1; i >= 0; i--)
     {
      ulong t = PositionGetTicket(i);
      if(t == 0 || !PositionSelectByTicket(t)) continue;
      if(PositionGetString(POSITION_SYMBOL) != _Symbol || PositionGetInteger(POSITION_MAGIC) == ownMagic) continue;
      int side = PositionGetInteger(POSITION_TYPE) == POSITION_TYPE_BUY ? 1 : -1;
      if(side != dir) return (side == 1 ? "a buy" : "a sell") + " is open (" + MagicName(PositionGetInteger(POSITION_MAGIC)) + ")";
     }
   return "";
  }
