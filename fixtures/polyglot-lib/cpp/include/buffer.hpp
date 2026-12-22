#pragma once

#include <cstddef>
#include <vector>

namespace polylib {

class RingBuffer {
public:
    explicit RingBuffer(std::size_t capacity);
    bool push(int value);
    std::size_t size() const;

private:
    std::vector<int> data_;
    std::size_t capacity_;
};

}  // namespace polylib
