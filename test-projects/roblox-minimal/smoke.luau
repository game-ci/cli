local example = require(game:GetService("ReplicatedStorage"):WaitForChild("Example", 10))
assert(example.Ready, "Example module failed to initialize")
return true
