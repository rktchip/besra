#include "buffer.hpp"

namespace polylib {

RingBuffer::RingBuffer(std::size_t capacity) : capacity_(capacity) {
    data_.reserve(capacity);
}

bool RingBuffer::push(int value) {
    if (data_.size() >= capacity_) {
        return false;
    }
    data_.push_back(value);
    return true;
}

std::size_t RingBuffer::size() const {
    return data_.size();
}

}  // namespace polylib
